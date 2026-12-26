package io.traincloud;

import java.sql.*;
import org.apache.flink.api.common.eventtime.WatermarkStrategy;
import org.apache.flink.api.common.serialization.SimpleStringSchema;
import org.apache.flink.api.common.state.*;
import org.apache.flink.configuration.Configuration;
import org.apache.flink.connector.kafka.source.KafkaSource;
import org.apache.flink.connector.kafka.source.enumerator.initializer.OffsetsInitializer;
import org.apache.flink.shaded.jackson2.com.fasterxml.jackson.databind.JsonNode;
import org.apache.flink.shaded.jackson2.com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment;
import org.apache.flink.streaming.api.functions.KeyedProcessFunction;
import org.apache.flink.streaming.api.functions.sink.RichSinkFunction;
import org.apache.flink.util.Collector;

public final class Live {
    static class Windows extends KeyedProcessFunction<String, String, String> {
        private transient ValueState<String> history;

        @Override public void open(Configuration conf) {
            ValueStateDescriptor<String> desc = new ValueStateDescriptor<>("attempt", String.class);
            desc.enableTimeToLive(StateTtlConfig.newBuilder(java.time.Duration.ofHours(74)).build());
            history = getRuntimeContext().getState(desc);
        }

        @Override public void processElement(String raw, Context context, Collector<String> output) throws Exception {
            JsonNode row = Rules.JSON.readTree(raw);
            String prev = history.value();
            ObjectNode state = prev == null ? Rules.JSON.createObjectNode() : (ObjectNode)Rules.JSON.readTree(prev);
            long id = row.get("id").asLong();
            if (id <= state.path("last").asLong()) return;
            JsonNode data = row.get("payload");
            ObjectNode out;
            switch (row.get("kind").asText()) {
                case "metric": out = Rules.metric(state, data); break;
                case "usage": out = Rules.usage(data); break;
                default: out = Rules.JSON.createObjectNode();
            }
            output.collect(id + " " + out.toString());
            state.put("last", id);
            history.update(state.toString());
        }
    }

    static class Store extends RichSinkFunction<String> {
        private transient Connection db;
        private transient PreparedStatement insert;
        @Override public void open(Configuration conf) throws Exception {
            db = Bridge.connect();
            insert = db.prepareStatement("INSERT INTO stream_result(id,analysis) "
                + "SELECT id,?::jsonb FROM stream_outbox WHERE id=? ON CONFLICT DO NOTHING");
        }
        @Override public void invoke(String row, Context context) throws Exception {
            int split = row.indexOf(' ');
            insert.setString(1, row.substring(split+1));
            insert.setLong(2, Long.parseLong(row.substring(0,split)));
            insert.executeUpdate();
        }
        @Override public void close() throws Exception {
            if (db != null) db.close();
        }
    }

    public static void main(String[] args) throws Exception {
        Configuration config = new Configuration();
        config.setString("rest.bind-address", "127.0.0.1");
        config.setString("rest.port", "8081");
        config.setString("taskmanager.memory.network.min", "64m");
        config.setString("taskmanager.memory.network.max", "64m");
        config.setString("taskmanager.memory.managed.size", "32m");
        config.setString("restart-strategy.type", "fixed-delay");
        config.setString("restart-strategy.fixed-delay.attempts", "5");
        config.setString("restart-strategy.fixed-delay.delay", "5 s");
        StreamExecutionEnvironment env = StreamExecutionEnvironment.createLocalEnvironmentWithWebUI(config);
        env.setParallelism(1);
        env.enableCheckpointing(15000);
        env.getCheckpointConfig().setCheckpointStorage("hdfs://traincloud/traincloud-flink/checkpoints");
        env.getCheckpointConfig().setCheckpointTimeout(60000);
        KafkaSource<String> events = KafkaSource.<String>builder()
            .setBootstrapServers(Bridge.BROKER).setTopics(Bridge.TOPIC).setGroupId("traincloud-s2")
            .setStartingOffsets(OffsetsInitializer.earliest())
            .setValueOnlyDeserializer(new SimpleStringSchema()).build();
        env.fromSource(events, WatermarkStrategy.noWatermarks(), "training outbox").uid("source")
            .keyBy(value -> {
                JsonNode row = Rules.JSON.readTree(value);
                return row.get("run_id").asText() + ":" + row.get("attempt").asInt();
            })
            .process(new Windows()).name("30s rolling diagnostics and usage").uid("windows")
            .addSink(new Store()).name("idempotent results").uid("result");
        env.execute("TrainCloud live");
    }
}
