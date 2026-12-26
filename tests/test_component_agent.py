"""Simulate switchovers without sending commands to running clusters."""
from unittest import TestCase
from unittest.mock import Mock, patch

from deploy.ops import agent


class ComponentAgentTests(TestCase):
    @patch.object(agent.time, "sleep")
    @patch.object(agent, "redis_cmd", return_value="OK")
    @patch.object(agent, "run")
    def test_switch_rechecks_active_tasks_target_and_redundancy(self, run, redis, sleep):
        for component, first, last in [("redis", "cache-0", "cache-1"), ("hdfs", "nn-0", "nn-1")]:
            with self.subTest(component=component):
                run.reset_mock()
                redis.reset_mock()
                db = Mock()
                probe = Mock(return_value=dict(primary=first, healthy=True))
                with patch.dict(agent.PROBES, {component: probe}):
                    db.execute.return_value.fetchone.return_value = {"active": 1}
                    self.assertIsNone(agent.execute(db, component, "failover", first))
                    db.execute.return_value.fetchone.return_value = {"active": 0}
                    self.assertIsNone(agent.execute(db, component, "failover", last))
                    probe.return_value = dict(primary=first, healthy=False)
                    self.assertIsNone(agent.execute(db, component, "failover", first))
                    redis.assert_not_called()
                    run.assert_not_called()
                    probe.side_effect = [dict(primary=first, healthy=True), dict(primary=last, healthy=False),
                                         dict(primary=last, healthy=True)]
                    self.assertIn(last, agent.execute(db, component, "failover", first))
                    self.assertEqual(probe.call_count, 6)
                    if component == "redis":
                        redis.assert_called_once_with(0, "sentinel failover traincloud", True)
                        run.assert_not_called()
                    else:
                        run.assert_called_once_with(agent.HDFS, first, "hadoop", "hdfs haadmin -failover nn0 nn1", 40)
                        redis.assert_not_called()

    @patch.object(agent.time, "sleep")
    @patch.object(agent, "flink")
    def test_checkpoint_waits_for_trigger_and_requires_checkpoint_id(self, flink, sleep):
        probe = Mock(return_value={"primary": "job", "in_progress": 0})
        with patch.dict(agent.PROBES, {"flink": probe}):
            flink.side_effect = [{"request-id": "abc"}, {"status": {"id": "IN_PROGRESS"}},
                                 {"status": {"id": "COMPLETED"}, "operation": {"checkpointId": 22}}]
            self.assertIn("#22", agent.execute(Mock(), "flink", "checkpoint", "job"))
            flink.assert_called_with("/jobs/job/checkpoints/abc")
            flink.side_effect = [{"request-id": "def"}, {"status": {"id": "COMPLETED"},
                                  "operation": {"failure-cause": {}}}]
            self.assertIsNone(agent.execute(Mock(), "flink", "checkpoint", "job"))
