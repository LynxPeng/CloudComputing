package io.traincloud;

import org.apache.flink.shaded.jackson2.com.fasterxml.jackson.databind.node.ObjectNode;

/** Run with assertions enabled and the default thresholds. */
public final class RulesTest {
    public static void main(String[] args) throws Exception {
        ObjectNode state = Rules.JSON.createObjectNode();
        ObjectNode point = Rules.JSON.createObjectNode().put("reward_std", 0);
        ObjectNode result = null;
        for (int i : new int[]{1, 3, 2}) {
            point.put("timestamp", "2026-12-26T07:00:0" + i + ".446433+00:00").put("loss", i)
                .put("steps_per_second", i == 3 ? 1 : 10).put("grad_norm", i == 3 ? 15 : 1);
            result = Rules.metric(state, point);
            if (i == 3) assert result.path("alerts").toString().contains("gradient_spike");
        }
        assert result.path("mean_loss").asDouble() == 2;
        assert result.path("alerts").size() == 3;
        assert Rules.metric(state, point.put("timestamp", "2026-12-26T06:58:00Z")).path("late").asBoolean();
        ObjectNode u = Rules.JSON.createObjectNode().put("cpu_cores", 2).put("memory_mib", 3584)
            .put("disk_mib", 8192).put("gpu_slots", 0);
        u.putObject("rates").put("cpu",100).put("memory",10).put("disk",1).put("gpu",1000);
        assert Rules.usage(u).get("estimate").isNull();
        assert Rules.usage(u.put("seconds", 0)).get("estimate").asDouble() == 0;
        assert Rules.usage(u.put("seconds", 30.5).put("credits",2.05875)).path("reconciled").asBoolean();
        assert !Rules.usage(u.put("credits", 1)).path("reconciled").asBoolean();
    }
}
