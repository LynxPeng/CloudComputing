import os
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from uuid import uuid4

from fastapi import HTTPException

from traincloud.asset_api import resolve_resources
from traincloud.hdfs import DOMAIN, target
from traincloud.jobs import JobSettings, TaskResources, training_job
from traincloud.artifacts import checkpoint_manifest
from traincloud.workflow import StageRequest


class DistributedTests(TestCase):
    settings = JobSettings("traincloud", "worker", "artifacts", "", train_device="cpu",
                           node_selector={"pool": "cpu"}, queue="training",
                           distributed_cpu=True, webhdfs=True)

    def test_indexed_job_is_suspended_and_uses_distinct_nodes(self):
        job = training_job(uuid4(), 1, "sft", self.settings,
                           TaskResources(cpu_cores=1, memory_mib=2048, disk_mib=4096), workers=2, hdfs=True)
        self.assertEqual(job["metadata"]["labels"]["kueue.x-k8s.io/queue-name"], "training")
        spec = job["spec"]
        self.assertTrue(spec["suspend"])
        self.assertEqual((spec["completionMode"], spec["completions"], spec["parallelism"]), ("Indexed", 2, 2))
        template = spec["template"]
        self.assertEqual(template["metadata"]["labels"]["traincloud.io/webhdfs"], "enabled")
        rule = template["spec"]["affinity"]["podAntiAffinity"]["requiredDuringSchedulingIgnoredDuringExecution"][0]
        self.assertEqual(rule["topologyKey"], "kubernetes.io/hostname")
        single = training_job(uuid4(), 1, "pretrain", replace(self.settings, queue=""),
                              TaskResources(cpu_cores=1, memory_mib=2048, disk_mib=4096))
        self.assertNotIn("suspend", single["spec"])
        self.assertNotIn("traincloud.io/webhdfs", single["spec"]["template"]["metadata"]["labels"])

    def test_reject_unavailable_or_unsupported_options(self):
        for stage, config in [("grpo", {"workers": 2}), ("evaluate", {"dataset_storage": "hdfs"}),
                              ("sft", {"workers": True}), ("pretrain", {"workers": 3}),
                              ("sft", {"dataset_storage": "https://example.org"})]:
            with self.assertRaises(ValueError):
                StageRequest(stage=stage, config=config)
        with patch.dict(os.environ, TRAIN_DEVICE="cpu", DISTRIBUTED_CPU="false", WEBHDFS_ENABLED="false"):
            for option in [{"workers": 2}, {"dataset_storage": "hdfs"}]:
                with self.assertRaises(HTTPException):
                    resolve_resources(StageRequest(stage="pretrain", config=option))

    @patch.dict(os.environ, TRAIN_DEVICE="cpu", DISTRIBUTED_CPU="true", CPU_NODE_SELECTOR='{}')
    def test_identical_nodes_each_count_for_admission(self):
        node = {"status": {"allocatable": {"cpu": "1", "memory": "4Gi", "ephemeral-storage": "10Gi"}}}
        request = StageRequest(stage="continue-pretrain", config={"workers": 2})
        with patch("traincloud.infrastructure.worker_nodes", return_value=[node]):
            with self.assertRaises(HTTPException):
                resolve_resources(request)
        with patch("traincloud.infrastructure.worker_nodes", return_value=[node, node]):
            self.assertEqual(resolve_resources(request)["cpu_cores"], 1)

    def test_requires_both_rng_files(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "checkpoint-2"
            path.mkdir()
            (path / "commit.json").write_text('{"step":2,"training_method":"full","objective":"causal_lm"}', encoding="utf8")
            for name in ("optimizer.pt", "scheduler.pt", "model.safetensors",
                         "config.json", "tokenizer.json", "rng_state_0.pth"):
                (path / name).write_bytes(b"{}")
            (path / "trainer_state.json").write_bytes(b'{"global_step":2}')
            self.assertFalse(checkpoint_manifest(path))
            (path / "rng_state_1.pth").write_bytes(b"state")
            self.assertTrue(checkpoint_manifest(path))
            (path / "commit.json").write_text('{"step":2,"training_method":"qlora","objective":"causal_lm"}', encoding="utf8")
            self.assertFalse(checkpoint_manifest(path))
            (path / "low_rank.safetensors").write_bytes(b"adapter")
            self.assertTrue(checkpoint_manifest(path))
            self.assertFalse(checkpoint_manifest(path, 1))
            (path / "model.safetensors.index.json").write_bytes(b'{"weight_map":{"a":"model-00001-of-00001.safetensors"}}')
            self.assertFalse(checkpoint_manifest(path, 2))
            (path / "model-00001-of-00001.safetensors").write_bytes(b"weights")
            self.assertTrue(checkpoint_manifest(path, 2))
            (path / "rng_state_0.pth").unlink()
            (path / "rng_state_1.pth").unlink()
            (path / "rng_state.pth").write_bytes(b"state")
            self.assertFalse(checkpoint_manifest(path, 2))
            for invalid in ("", "null", "[]", '{"step":2}', '{"step":2,"training_method":"full"}', '{"step":1}'):
                (path / "commit.json").write_text(invalid, encoding="utf8")
                self.assertFalse(checkpoint_manifest(path))

    def test_restore_optimizer_on_indexed_cpu(self):
        import torch
        from unittest.mock import PropertyMock
        from transformers import TrainingArguments
        from traincloud.distributed import CpuDDPArguments

        with TemporaryDirectory() as temp:
            args = CpuDDPArguments(output_dir=temp, use_cpu=True, report_to=[])
            path = Path(temp) / "optimizer.pt"
            torch.save({"step": torch.tensor(3)}, path)
            with patch.object(TrainingArguments, "device", new_callable=PropertyMock,
                              return_value=torch.device("cpu:0")):
                restored = torch.load(path, map_location=args.device, weights_only=True)
                self.assertEqual(restored["step"].item(), 3)

    @patch.dict(os.environ, TRAIN_DEVICE="cpu", DISTRIBUTED_CPU="true", KUEUE_QUEUE="training",
                KUEUE_CAPACITY='{"cpu_cores":4,"memory_mib":10240,"disk_mib":24576}')
    def test_reject_impossible_queue_reservation(self):
        request = StageRequest(stage="sft", config={"workers": 2},
                               resources={"cpu_cores": 1, "memory_mib": 6000, "disk_mib": 4096})
        with self.assertRaisesRegex(HTTPException, "Kueue"):
            resolve_resources(request)

    def test_only_internal_data_nodes_and_selected_path(self):
        url = f"http://dn-0.{DOMAIN}:9864/webhdfs/v1/file?op=OPEN"
        self.assertEqual(target(url, "/file")[0], f"dn-0.{DOMAIN}")
        for invalid in [url.replace(DOMAIN, "example.org"), url.replace("9864", "80"),
                        url.replace("file", "other"), url.replace("dn-0", "user@dn-0")]:
            with self.assertRaises(ValueError):
                target(invalid, "/file")
