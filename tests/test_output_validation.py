"""Exercise the shared-volume checks without needing a trainer or a cluster."""
import tarfile
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from traincloud.artifacts import write_json
from traincloud.output_validation import commit_output, verify_output


class OutputValidationTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.folder = self.root / "attempt"
        self.folder.mkdir()

    def publish(self, stage, result, inputs):
        args = self.root, self.folder, stage, {}, result, inputs
        commit_output(*args)
        verify_output(*args)
        return args

    def test_split_count_source_and_truncation(self):
        for split in ("train", "validation", "test"):
            (self.folder / f"{split}.jsonl").write_bytes(b"{}\n" if split == "train" else b"")
        counts = {"train": 1, "validation": 0, "test": 0}
        result = {"counts": counts, "dataset": "attempt", "asset_id": "dataset"}
        inputs = {"source": {"id": "dataset"}}
        args = self.publish("prepare-data", result, inputs)
        counts["train"] = 2
        with self.assertRaises(ValueError):
            verify_output(*args)
        with self.assertRaisesRegex(ValueError, "row count"):
            commit_output(*args)
        counts["train"] = 1
        with self.assertRaisesRegex(ValueError, "source"):
            verify_output(*args[:-1], {"source": {"id": "different"}})
        (self.folder / "train.jsonl").write_bytes(b"{")
        with self.assertRaisesRegex(ValueError, "changed"):
            verify_output(*args)

    def test_shard_loss_and_other_attempt_are_rejected(self):
        model = self.folder / "model"
        model.mkdir()
        shard = model / "model-00001-of-00001.safetensors"
        shard.write_bytes(b"weights")
        write_json(model / "config.json", {})
        write_json(model / "tokenizer.json", {})
        write_json(model / "model.safetensors.index.json", {"weight_map": {"w": shard.name}})
        result = {"model": "attempt/model"}
        args = self.publish("import-model", result, {})
        result["model"] = "elsewhere/model"
        with self.assertRaisesRegex(ValueError, "misplaced"):
            verify_output(*args)
        result["model"] = "attempt/model"
        shard.unlink()
        with self.assertRaisesRegex(ValueError, "index"):
            verify_output(*args)

    def test_report_alone_is_not_a_delivery(self):
        report = self.folder / "report.json"
        summary = {"metrics": {"score": 1}, "model_version_id": "m", "dataset_version_id": "d"}
        write_json(report, summary)
        package = self.folder / "model.tar.gz"
        with tarfile.open(package, "w:gz") as tar:
            for name in ("model/config.json", "model/model.safetensors", "model/tokenizer.json", "report.json"):
                tar.add(report, arcname=name)
        args = self.publish("evaluate", {**summary, "report": "attempt/report.json",
                                         "export": "attempt/model.tar.gz"},
                            {"model": {"id": "m"}, "dataset": {"id": "d"}})
        package.unlink()
        with self.assertRaisesRegex(ValueError, "model.tar.gz"):
            verify_output(*args)

    def test_prepare_model_requires_all_cache_files_and_matching_preflight(self):
        model = self.folder / "initialization"
        write_json(model / "config.json", {})
        write_json(model / "tokenizer.json", {})
        samples = self.folder / "causal-samples"
        samples.mkdir()
        splits = {}
        for name in ("train", "validation", "test"):
            (samples / f"{name}.jsonl").write_bytes(b"{}\n")
            splits[name] = {"samples": 1}
        report = self.folder / "preflight.json"
        write_json(report, {"dataset": "prepared", "splits": splits})
        result = {"model_config": "attempt/initialization", "preflight": "attempt/preflight.json",
                  "dataset_preflight": splits, "sample_cache": "attempt/causal-samples"}
        args = self.publish("prepare-model", result, {"dataset": {"id": "d", "path": "prepared"}})
        (samples / "validation.jsonl").unlink()
        with self.assertRaises(OSError):
            verify_output(*args)
        write_json(report, {"dataset": "other", "splits": splits})
        with self.assertRaisesRegex(ValueError, "preflight"):
            verify_output(*args)
