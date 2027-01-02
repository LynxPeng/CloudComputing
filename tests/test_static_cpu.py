"""Exercise CPU scheduling without a cluster or cloud credentials."""
import json
import os
import unittest
from pathlib import Path
from types import SimpleNamespace as Obj
from unittest.mock import MagicMock, Mock, patch
from uuid import uuid4

from traincloud.controller import Controller, job_settings
from traincloud.jobs import CPU_STAGES, GPU_STAGES, TaskResources, training_job


class StaticCpuTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {
            "TRAIN_DEVICE": "cpu", "POD_NAMESPACE": "traincloud",
            "ARTIFACTS_CLAIM": "shared", "WORKER_IMAGE": "data", "TRAINING_IMAGE": "trainer",
            "CPU_NODE_SELECTOR": '{"traincloud.io/worker":"cpu"}',
            "CPU_TOLERATIONS": '[{"key":"traincloud.io/worker","value":"cpu","effect":"NoSchedule"}]',
            "GPU_NODE_SELECTOR": '{"other":"gpu"}', "RUNTIME_CLASS": "nvidia",
        }, clear=True))

    def test_all_stages_use_native_placement_on_fixed_workers(self):
        settings = job_settings()
        for stage in CPU_STAGES | GPU_STAGES:
            with self.subTest(stage=stage):
                pod = training_job(uuid4(), 1, stage, settings,
                                   TaskResources(cpu_cores=1, memory_mib=2048, disk_mib=4096))["spec"]["template"]["spec"]
                self.assertNotIn("schedulingGates", pod)
                self.assertNotIn("nodeName", pod)
                self.assertNotIn("runtimeClassName", pod)
                self.assertEqual(pod["nodeSelector"], {"traincloud.io/worker": "cpu"})
                self.assertEqual(pod["tolerations"], json.loads(os.environ["CPU_TOLERATIONS"]))
                self.assertEqual(pod["volumes"][0]["persistentVolumeClaim"]["claimName"], "shared")
                worker = pod["containers"][0]
                self.assertIn({"name": "TRAIN_DEVICE", "value": "cpu"}, worker["env"])
                self.assertEqual(set(worker["resources"]["limits"]), {"cpu", "memory", "ephemeral-storage"})
                self.assertEqual(worker["resources"]["requests"], worker["resources"]["limits"])

    def test_shared_export_and_pinned_release(self):
        os.environ.update(ARTIFACT_NFS_SERVER="master", ARTIFACT_NFS_PATH="/shared",
                          TRAINCLOUD_CODE_MAP="tc-code-123")
        pod = training_job(uuid4(), 1, "pretrain", job_settings(),
                           TaskResources(cpu_cores=1, memory_mib=2048, disk_mib=4096))["spec"]["template"]["spec"]
        self.assertEqual(pod["volumes"][0]["nfs"], {"server": "master", "path": "/shared"})
        self.assertEqual(pod["volumes"][1]["configMap"]["name"], "tc-code-123")
        self.assertTrue(pod["containers"][0]["volumeMounts"][1]["readOnly"])
        os.environ["TRAINCLOUD_CODE_MAP"] = "tc-src-rev-0,tc-src-rev-1"
        pod = training_job(uuid4(), 1, "pretrain", job_settings(),
                           TaskResources(cpu_cores=1, memory_mib=2048, disk_mib=4096))["spec"]["template"]["spec"]
        self.assertEqual(pod["volumes"][1]["projected"]["sources"],
                         [{"configMap":{"name": "tc-src-rev-0"}}, {"configMap":{"name": "tc-src-rev-1"}}])

    def test_fail_fast_for_unsafe_placement_or_incomplete_storage(self):
        for invalid in ({"CPU_NODE_SELECTOR": "{}"}, {"TRAIN_DEVICE": "invalid"},
                        {"ARTIFACT_NFS_SERVER": "master"}, {"ARTIFACT_NFS_PATH": "/share"}):
            with self.subTest(config=invalid), patch.dict(os.environ, invalid):
                with self.assertRaises(ValueError):
                    job_settings()

    def test_insufficient_capacity_keeps_the_same_job_pending(self):
        run_id = uuid4()
        db = MagicMock()
        conn = db.connect.return_value.__enter__.return_value
        run = dict(id=run_id, stage="pretrain", status="submitted",
                   pipeline_id=None, position=0, attempt=1, job_uid="uid", reserved=True)
        conn.execute.return_value.fetchone.side_effect = [{"pipeline_id": None}, run]
        conn.execute.return_value.fetchall.return_value = []
        controller = Controller(db, Mock(), Mock(), job_settings(), Path("."), ["pretrain"])
        controller.update = Mock()
        controller.batch.read_namespaced_job.return_value = Obj(
            metadata=Obj(labels={"traincloud.io/run": str(run_id)}, uid="uid"), status=Obj(conditions=[]))
        reason = "Insufficient memory"
        condition = Obj(type="PodScheduled", status="False", message=reason)
        controller.core.list_namespaced_pod.return_value.items = [
            Obj(metadata=Obj(owner_references=[]), status=Obj(phase="Pending", conditions=[condition]))]
        controller.reconcile(run_id)
        controller.update.assert_called_once_with(conn, run_id, "pending", "uid", reason)
        controller.batch.delete_namespaced_job.assert_not_called()
        controller.batch.create_namespaced_job.assert_not_called()
