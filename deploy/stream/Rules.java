package io.traincloud;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.time.OffsetDateTime;
import java.util.*;
import org.apache.flink.shaded.jackson2.com.fasterxml.jackson.databind.*;
import org.apache.flink.shaded.jackson2.com.fasterxml.jackson.databind.node.*;

/** Event-time features for one attempt. Never mutate billing or training state. */
final class Rules {
    static final ObjectMapper JSON = new ObjectMapper()
        .enable(DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS);
    static final double GRAD_LIMIT = Double.parseDouble(System.getenv().getOrDefault("GRAD_LIMIT", "10"));
    static final double SPEED_RATIO = Double.parseDouble(System.getenv().getOrDefault("SPEED_RATIO", "0.25"));

    static ObjectNode usage(JsonNode u) {
        ObjectNode out = JSON.createObjectNode();
        if (!u.hasNonNull("seconds")) return out.putNull("estimate");
        JsonNode rates = u.path("rates");
        BigDecimal hourly = BigDecimal.ZERO;
        String[] fields = {"cpu_cores", "gpu_slots", "memory_mib", "disk_mib"};
        String[] keys = {"cpu", "gpu", "memory", "disk"};
        for (int i = 0; i < keys.length; i++) {
            BigDecimal cost = u.get(fields[i]).decimalValue().multiply(rates.get(keys[i]).decimalValue());
            hourly = hourly.add(i < 2 ? cost : cost.divide(BigDecimal.valueOf(1024)));
        }
        BigDecimal amount = hourly.multiply(u.get("seconds").decimalValue())
            .divide(BigDecimal.valueOf(3600), 6, RoundingMode.HALF_UP);
        out.put("estimate", amount);
        if (u.hasNonNull("credits")) out.put("reconciled", amount.compareTo(u.get("credits").decimalValue()) == 0);
        return out;
    }

    static void average(ObjectNode out, List<JsonNode> points, String field, String name) {
        OptionalDouble avg = points.stream().map(n -> n.path(field)).filter(JsonNode::isNumber)
            .mapToDouble(JsonNode::asDouble).average();
        if (avg.isPresent() && Double.isFinite(avg.getAsDouble())) out.put(name, avg.getAsDouble());
    }

    static ObjectNode metric(ObjectNode state, JsonNode m) {
        ObjectNode out = JSON.createObjectNode();
        ArrayNode alerts = out.putArray("alerts");
        if (m.path("invalid_metrics").size() > 0 || m.path("grad_nonfinite_fraction").asDouble() > 0)
            alerts.add("nonfinite");
        if (m.path("grad_norm").asDouble() > GRAD_LIMIT) alerts.add("gradient_spike");
        if (!m.has("loss")) return out; // evaluation records and summaries are still delivered
        long ts;
        try { ts = OffsetDateTime.parse(m.path("timestamp").asText()).toInstant().toEpochMilli(); }
        catch (RuntimeException badTime) { return out.put("invalid_time", true); }
        long latest = Math.max(ts, state.path("latest").asLong());
        state.put("latest", latest);
        if (ts < latest - 30000) return out.put("late", true);
        List<JsonNode> points = new ArrayList<>();
        for (JsonNode row : state.path("points"))
            if (row.path("ts").asLong() >= latest - 30000) points.add(row);
        ObjectNode point = JSON.createObjectNode().put("ts", ts);
        for (String key : new String[]{"loss","grad_norm","steps_per_second","tokens_per_second","reward_std","reward"})
            if (m.path(key).isNumber()) point.set(key, m.get(key));
        points.add(point);
        points.sort(Comparator.comparingLong(n -> n.get("ts").asLong()));
        if (points.size() > 256) points.remove(0);
        state.putArray("points").addAll(points);
        out.put("samples", points.size()).put("window_end_ms", latest);
        for (String key : new String[]{"loss","grad_norm","steps_per_second","tokens_per_second","reward"})
            average(out, points, key, "mean_" + key);
        int n = points.size();
        if (n >= 3) {
            JsonNode a = points.get(n-3), b = points.get(n-2), c = points.get(n-1);
            if (a.path("loss").asDouble(Double.NaN) < b.path("loss").asDouble(Double.NaN)
                && b.path("loss").asDouble(Double.NaN) < c.path("loss").asDouble(Double.NaN))
                alerts.add("loss_rising");
            if (points.subList(n-3,n).stream().allMatch(p -> p.path("reward_std").asDouble(Double.NaN) == 0))
                alerts.add("reward_flat");
            ObjectNode base = JSON.createObjectNode();
            average(base, points.subList(0,n-1), "steps_per_second", "speed");
            if (c.path("steps_per_second").asDouble(Double.NaN) < SPEED_RATIO * base.path("speed").asDouble())
                alerts.add("slowdown");
        }
        return out;
    }
}
