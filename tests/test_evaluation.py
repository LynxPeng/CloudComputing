import hashlib
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from uuid import uuid4

import test_asset_handoff
import test_auth_api
from traincloud.evaluation import evaluate
from traincloud.evaluation import generated_metrics
from traincloud.jobs import JobSettings, scope_artifacts, TaskResources, training_job
from traincloud.official_examples import bundle, publish
from traincloud.workflow import StageRequest


class EvaluationTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ, TRAIN_DEVICE="cpu", HF_HUB_OFFLINE="1", ALLOW_PYTHON_METRICS="true"))
        model = {"id": "base", "format": "model", "path": publish(self.root, *bundle("nano-gpt"))}
        self.inputs = {"model": model, "baseline": model, "dataset": {"id": "qa", "format": "prepared_dataset",
                       "path": publish(self.root, *bundle("addition"))}}
        self.output = self.root / "report"
        self.output.mkdir()

    def score(self, config):
        return evaluate(self.root, self.output, {"inputs": self.inputs, "config": config})

    def plugin(self, source):
        plugin_id = str(uuid4())
        directory = self.root / "metrics"
        directory.mkdir(exist_ok=True)
        (directory / f"{plugin_id}.py").write_bytes(source.encode())
        return {"metric": "python", "plugin_id": plugin_id, "plugin_sha256": hashlib.sha256(source.encode()).hexdigest(),
                "function": "grade", "parameters": {"weight": 2}, "max_new_tokens": 2, "max_samples": 3}

    def test_custom_plugin_receives_generated_predictions_references_and_data(self):
        config = self.plugin(
            "def grade(predictions, references, rows, parameters):\n"
            "    assert len(predictions) == len(rows) == len(references) == 3\n"
            "    assert references == [row['target'] for row in rows]\n"
            "    return parameters['weight'] * len(predictions)\n")
        result = self.score(config)
        self.assertEqual(result["metrics"]["score"], 6)
        self.assertEqual(result["baseline"]["metrics"], result["metrics"])
        self.assertEqual(result["metrics"]["samples"], 3)
        report = json.loads((self.root / result["report"]).read_text(encoding="utf8"))
        self.assertEqual(report["config"]["plugin_sha256"], config["plugin_sha256"])
        self.assertEqual(report["dataset_version_id"], "qa")
        self.assertEqual(report["available_samples"], 10)

    def test_worker_checks_switch_digest_and_scalar(self):
        config = self.plugin("def grade(**kwargs):\n    return float('nan')\n")
        with patch.dict(os.environ, ALLOW_PYTHON_METRICS="false"), self.assertRaisesRegex(ValueError, "disabled"):
            self.score(config)
        with self.assertRaisesRegex(ValueError, "digest"):
            self.score({**config, "plugin_sha256": "0"*64})
        with self.assertRaisesRegex(ValueError, "finite"):
            self.score(config)

    def test_unsupported_metric_and_irrelevant_parameters_are_rejected(self):
        for config in [{"metric": "unsupported"}, {"metric": "python"}, {"split": "all"},
                       {"metric": "exact_match", "prompt_template": "oops"}, {"max_samples": -1},
                       {"metric": "perplexity", "function": "metric"}, {"metric": "python", "plugin_id": "../x"}]:
            with self.subTest(config=config), self.assertRaises(ValueError):
                StageRequest(stage="evaluate", config=config)

    def test_job_mounts_only_selected_metric_read_only(self):
        plugin = self.plugin("def grade(**kwargs): return 1")
        settings = JobSettings("test", "worker", "pvc", "gpu", allow_python_metrics=True)
        job = training_job(uuid4(), 1, "evaluate", settings,
                           TaskResources(cpu_cores=1, memory_mib=2048, disk_mib=4096, gpu_resource="gpu"))
        scope_artifacts(job, {"stage": "evaluate", "config": plugin, "owner_id": uuid4()}, {}, None)
        container = job["spec"]["template"]["spec"]["containers"][0]
        self.assertIn({"name": "ALLOW_PYTHON_METRICS", "value": "true"}, container["env"])
        self.assertEqual([v["subPath"] for v in container["volumeMounts"] if v.get("readOnly")],
                         [f"metrics/{plugin['plugin_id']}.py"])

    def test_f1_uses_counts_and_explicit_class_averaging(self):
        y, ref = ["yes", "no", "no"], ["yes", "yes", "no"]
        for mode, expected in [("micro", 2/3), ("weighted", 2/3), ("macro", 2/3)]:
            got = generated_metrics({"metric": "f1", "f1_average": mode}, y, ref, [{}, {}, {}])
            self.assertAlmostEqual(got["f1"], expected)
        got = generated_metrics({"metric": "f1"}, ["a a a", "北方"], ["a b", "北风"], [{}, {}])
        self.assertAlmostEqual(got["f1"], .45)
        got = generated_metrics({"metric": "f1", "f1_average": "macro"}, ["X", "X", "X"], ["X", "X", "Y"], [{}, {}, {}])
        self.assertAlmostEqual(got["f1"], .4)

    def test_corpus_bleu_brevity_clipping_and_effective_order(self):
        import math
        def bleu(y, ref, **options):
            return generated_metrics({"metric": "bleu", **options}, y, ref, [{} for _ in y])["bleu"]
        self.assertAlmostEqual(bleu(["a b"], ["a b c d"]), math.exp(-1))
        self.assertAlmostEqual(bleu(["x x", "c"], ["x y", "c"], bleu_order=1), 2/3)
        self.assertEqual(bleu(["a b"], ["x b"]), 0)
        self.assertEqual(bleu([""], ["hello"]), 0)
        self.assertEqual(bleu(["Hi, there"], ["hi, there"], lowercase=True), 1)

    def test_rouge_ngram_and_sequence_f1_and_custom_aggregate(self):
        y, ref = ["a b c d"], ["a c b d"]
        scores = generated_metrics({"metric": "rouge"}, y, ref, [{}])
        self.assertEqual((scores["rouge1"], scores["rouge2"], scores["rougeL"]), (1, 0, .75))
        composite = generated_metrics({"metric": "weighted", "weights": {"exact_match": 1, "rougeL": 3}}, y, ref, [{}])
        self.assertAlmostEqual(composite["score"], .5625)
        with self.assertRaises(ValueError):
            StageRequest(stage="evaluate", config={"metric": "weighted", "weights": {"f1": 0}})
        with self.assertRaises(ValueError):
            StageRequest(stage="evaluate", config={"metric": "bleu", "f1_average": "macro"})

    def test_all_text_metrics_export_and_compare_same_subset(self):
        for metric, primary in [("exact_match", "exact_match"), ("f1", "f1"), ("bleu", "bleu"),
                                ("rouge", "rougeL"), ("weighted", "score")]:
            with self.subTest(metric=metric):
                result = self.score({"metric": metric, "max_samples": 2, "max_new_tokens": 2})
                self.assertEqual(result["primary_metric"], primary)
                self.assertIn(primary, result["metrics"])
                self.assertEqual(result["metrics"]["samples"], 2)
                self.assertEqual(result["metrics"], result["baseline"]["metrics"])


@unittest.skipUnless(test_auth_api.TEST_DSN, "Requires a PostgreSQL test database")
class MetricApiTests(unittest.TestCase):
    drop_schema = staticmethod(test_auth_api.AuthApiTests.drop_schema)
    bootstrap = test_auth_api.AuthApiTests.bootstrap
    login = test_auth_api.AuthApiTests.login
    create_user = test_auth_api.AuthApiTests.create_user
    setUp = test_asset_handoff.HandoffTests.setUp
    seed = test_asset_handoff.HandoffTests.seed

    def test_permissions_and_pinned_plugin(self):
        inputs = {"model": self.seed("model"), "dataset": self.seed("prepared_dataset")}
        source = {"source": "raise RuntimeError('never run in API')\ndef grade(**kw): return 2\n"}
        path = "/api/evaluation/metrics"
        with patch.dict(os.environ, ALLOW_PYTHON_METRICS="true"):
            self.assertEqual(self.client.post(path, json=source).status_code, 403)
            self.login("admin")
            with patch.dict(os.environ, ALLOW_PYTHON_METRICS="false"):
                self.assertEqual(self.client.post(path, json=source).status_code, 403)
            self.assertEqual(self.client.post(path, json={"source": "def("}).status_code, 422)
            uploaded = self.client.post(path, json=source)
            self.assertEqual(uploaded.status_code, 201, uploaded.text)
            version = uploaded.json()
            body = {"stage": "evaluate", "inputs": inputs, "config": {
                "metric": "python", "plugin_id": version["plugin_id"], "function": "grade",
                "plugin_sha256": version["sha256"]}}
            accepted = self.client.post("/api/tasks", json=body)
            self.assertEqual(accepted.status_code, 202, accepted.text)
            with patch.dict(os.environ, ALLOW_PYTHON_METRICS="false"):
                self.assertEqual(self.client.post("/api/tasks", json=body).status_code, 403)
            body["config"]["function"] = "missing"
            self.assertEqual(self.client.post("/api/tasks", json=body).status_code, 422)
            self.login("owner")
            self.assertEqual(self.client.post("/api/tasks", json=body).status_code, 403)
            self.assertEqual(self.client.post("/api/experiments", json={"name": "test", "tasks": [body]}).status_code, 403)
