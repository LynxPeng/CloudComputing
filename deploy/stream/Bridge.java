package io.traincloud;

import java.sql.*;
import java.util.Properties;
import org.apache.flink.kafka.shaded.org.apache.kafka.clients.producer.*;
import org.apache.flink.kafka.shaded.org.apache.kafka.common.serialization.StringSerializer;

/** Single ordered relay. A crash between acknowledgement and UPDATE can replay a batch. */
public final class Bridge {
    static final String TOPIC = "traincloud.v1";
    static final String BROKER = "kafka:9092";

    static Connection connect() throws SQLException {
        return DriverManager.getConnection(
            "jdbc:postgresql://traincloud-postgres.traincloud.svc.cluster.local:5432/"
            + System.getenv("STREAM_DB_NAME") + "?connectTimeout=5&socketTimeout=20",
            "tc_stream", System.getenv("STREAM_DB_PASSWORD"));
    }

    public static void main(String[] args) throws Exception {
        Properties props = new Properties();
        props.put("bootstrap.servers", BROKER);
        props.put("acks", "all");
        props.put("enable.idempotence", "true");
        props.put("max.block.ms", "15000");
        try (KafkaProducer<String,String> kafka = new KafkaProducer<>(
                 props, new StringSerializer(), new StringSerializer());
             Connection db = connect();
             Statement query = db.createStatement();
             PreparedStatement ack = db.prepareStatement("UPDATE stream_outbox SET published=true WHERE id=?")) {
            // Two-int keys occupy a separate PostgreSQL lock space from the
            // single-bigint transaction locks used by accounts and migrations.
            try (ResultSet lock = query.executeQuery("SELECT pg_try_advisory_lock(804196343, 1)")) {
                lock.next();
                if (!lock.getBoolean(1)) throw new SQLException("Relay is already running");
            }
            while (true) {
                java.util.List<java.util.concurrent.Future<RecordMetadata>> sent = new java.util.ArrayList<>();
                try (ResultSet rows = query.executeQuery(
                        "SELECT id,run_id||':'||attempt, (to_jsonb(o)-'published')::text "
                        + "FROM stream_outbox o WHERE NOT published AND NOT EXISTS "
                        + "(SELECT FROM stream_gate WHERE paused_until > now()) ORDER BY id LIMIT 64")) {
                    while (rows.next()) {
                        sent.add(kafka.send(new ProducerRecord<>(TOPIC, rows.getString(2), rows.getString(3))));
                        ack.setLong(1, rows.getLong(1));
                        ack.addBatch();
                    }
                }
                if (sent.isEmpty()) {
                    Thread.sleep(400);
                } else {
                    for (java.util.concurrent.Future<RecordMetadata> receipt : sent) receipt.get();
                    ack.executeBatch();
                }
            }
        }
    }
}
