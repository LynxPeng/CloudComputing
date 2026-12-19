"""Offline tests. No Kubernetes or Alibaba Cloud credentials required."""
import unittest
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace as Obj
from unittest.mock import MagicMock, Mock
from uuid import uuid4

from traincloud.controller import Controller
from traincloud.ecs_pool import CloudError, ECS, SKU
from traincloud.elastic import BUDGET_REASON, SIZE_REASON, Resources, idle_expired, plan
from traincloud.jobs import JobSettings, POOL_GATE, POOL_LABEL, REJECTED, training_job
from traincloud.pool_service import Pool


NEED = Resources(800, 1792)
SETTINGS = JobSettings("traincloud", "worker", "claim", "", elastic_pool="test",
                       nfs_server="10.1.0.1", nfs_path="/shared")


class ElasticTests(unittest.TestCase):
    def test_worker_uses_release_that_created_its_job(self):
        pinned = replace(SETTINGS, code_map="tc-code-aabbcc")
        job = training_job(uuid4(), 1, "pretrain", pinned)["spec"]["template"]["spec"]
        self.assertEqual(job["volumes"][-1]["configMap"]["name"], pinned.code_map)
        mount = job["containers"][0]["volumeMounts"][-1]
        self.assertEqual(mount["mountPath"], "/app/traincloud")
        self.assertTrue(mount["readOnly"])
        self.assertEqual(job["volumes"][0]["name"], "artifacts")

    def test_pack_then_scale_then_reject(self):
        tasks = [(i, NEED) for i in range(9)]
        decisions = list(plan({}, [], tasks, [], 671))
        self.assertEqual([a for _, a, _ in decisions], (["create"] + ["wait"] * 3) * 2 + ["reject"])
        self.assertEqual(decisions[-1][2], BUDGET_REASON)

    def test_reuse_before_waiting(self):
        decisions = list(plan({"live": NEED}, ["boot"], [(1, NEED), (2, NEED)], [900, 671], 671))
        self.assertEqual(decisions, [(1, "assign", "live"), (2, "wait", "boot")])

    def test_all_leases_count_until_release_confirmed(self):
        self.assertEqual(next(plan({}, [], [(1, NEED)], [1100], 900))[1], "create")
        self.assertEqual(next(plan({}, [], [(1, NEED)], [1101], 900)), (1, "reject", BUDGET_REASON))
        self.assertEqual(next(plan({}, [], [(1, NEED)], [100, 100], 100))[1], "reject")
        self.assertEqual(next(plan({}, [], [(1, NEED)], [], 0))[1], "wait")
        self.assertEqual(next(plan({}, [], [(1, Resources(4000, 10))], [], 671))[2], SIZE_REASON)

    def test_idle_resets_after_use(self):
        rec = {}
        self.assertFalse(idle_expired(rec, False, 10))
        self.assertFalse(idle_expired(rec, False, 1809))
        self.assertFalse(idle_expired(rec, True, 1810))
        self.assertFalse(idle_expired(rec, False, 1811))
        self.assertTrue(idle_expired(rec, False, 3611))

    def test_cpu_gated_jobs(self):
        for stage, memory in [("pretrain", "1792Mi"), ("prepare-data", "1024Mi")]:
            spec = training_job(uuid4(), 1, stage, SETTINGS)["spec"]["template"]["spec"]
            self.assertEqual(spec["nodeSelector"], {POOL_LABEL: "test"})
            self.assertEqual(spec["schedulingGates"], [{"name": POOL_GATE}])
            self.assertEqual(spec["volumes"][0]["nfs"]["path"], "/shared")
            self.assertEqual(spec["containers"][0]["resources"]["requests"]["memory"], memory)
            self.assertNotIn("runtimeClassName", spec)

    def test_quote_rounds_up_before_discounts_and_requires_disk(self):
        cloud = ECS({"zone": "test", "image": "ubuntu"})
        details = [{"Resource": "SystemDisk"}]
        price = dict(DetailInfos={"DetailInfo": details}, Currency="CNY",
                     OriginalPrice="0.8993979", TradePrice="0.1")
        cloud.call = Mock(return_value={"PriceInfo": {"Price": price}})
        self.assertEqual(cloud.quote(), 900)
        details.clear()
        with self.assertRaises(CloudError):
            cloud.quote()

    def test_refuse_master_and_foreign_leases(self):
        cloud = ECS({"master_id": "master", "pool": "test", "group": "sg"})
        for instance in ("master", "foreign"):
            row = dict(InstanceId=instance, InstanceName="worker", Tags={"Tag": [
                {"TagKey": "TrainCloudPool", "TagValue": "test"},
                {"TagKey": "TrainCloudLease", "TagValue": "a" if instance == "master" else "b"}]},
                InstanceType=SKU, InstanceChargeType="PostPaid", SpotStrategy="NoSpot",
                VpcAttributes={"VSwitchId": "vsw"}, SecurityGroupIds={"SecurityGroupId": ["sg"]})
            cloud.call = Mock(return_value={"Instances": {"Instance": [row]}})
            with self.assertRaisesRegex(CloudError, "OwnershipMismatch"):
                cloud.mutate(dict(id=instance, name="worker", token="a", sku=SKU, switch="vsw"))
            self.assertEqual(cloud.call.call_count, 1)

    def test_release_rechecks_pods_after_cordon(self):
        with TemporaryDirectory() as folder:
            cloud = Mock(cfg={"namespace": "traincloud"})
            pool = Pool(Mock(), cloud, Path(folder) / "leases.json")
            pool.pods = Mock(return_value=[Obj(spec=Obj(node_name="worker"))])
            node = Obj(spec=Obj(unschedulable=False), metadata=Obj(resource_version="1"))
            rec = dict(name="worker", idle=1)
            pool.release(rec, node, 2000)
            cloud.mutate.assert_not_called()
            self.assertNotIn("idle", rec)
            self.assertEqual(pool.core.patch_node.call_args.args[1]["spec"], {"unschedulable": False})

    def test_rejected_job_reports_reason_to_task(self):
        run_id = uuid4()
        db = MagicMock()
        conn = db.connect.return_value.__enter__.return_value
        run = dict(id=run_id, stage="pretrain", status="pending", publish_checkpoints=False,
                   pipeline_id=None, position=0, attempt=1, job_uid="uid")
        conn.execute.return_value.fetchone.side_effect = [{"mode": None}, run]
        conn.execute.return_value.fetchall.return_value = []
        controller = Controller(db, Mock(), Mock(), SETTINGS, Path("."), ["pretrain"])
        controller.update = Mock()
        controller.batch.read_namespaced_job.return_value = Obj(
            metadata=Obj(labels={"traincloud.io/run": str(run_id)}, uid="uid"), status=Obj(conditions=[]))
        controller.core.list_namespaced_pod.return_value.items = [
            Obj(metadata=Obj(annotations={REJECTED: BUDGET_REASON}),
                spec=Obj(scheduling_gates=[Obj(name=POOL_GATE)]))]
        controller.reconcile(run_id)
        controller.update.assert_called_once_with(conn, run_id, "failed", "uid", BUDGET_REASON)
        body = controller.batch.delete_namespaced_job.call_args.kwargs["body"]
        self.assertEqual(body.preconditions.uid, "uid")
