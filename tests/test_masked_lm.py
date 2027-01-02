import json
import math
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import test_auth_api
import test_asset_handoff
from traincloud.evaluation import evaluate
from traincloud.grpo import run_grpo
from traincloud.official_examples import bundle, publish
from traincloud.prepare_model import prepare_model
from traincloud.training import run_training
from traincloud.workflow import StageRequest


class MaskedLMTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, TRAIN_DEVICE="cpu", HF_HUB_OFFLINE="1"))
        self.root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.data = {"id": "zh", "format": "prepared_dataset", "path": publish(self.root, *bundle("wikipedia-zh"))}

    def prepare(self):
        options = {"architecture": "bert_mlm", "shape": {"n_layer": 1, "n_head": 2, "n_embd": 32, "n_positions": 64},
                   "vocab_size": 300, "sequence_length": 32}
        dest = self.root / "prepare"
        dest.mkdir()
        return prepare_model(self.root, dest, options, self.data)

    def test_dynamic_masks_exclude_special_tokens_and_evaluation_is_reproducible(self):
        from transformers import AutoTokenizer
        result = self.prepare()
        from traincloud.masked_lm import MaskedSamples
        tokenizer = AutoTokenizer.from_pretrained(self.root / result["model_config"], local_files_only=True)
        self.assertEqual(tokenizer("abc").input_ids[0], tokenizer.cls_token_id)
        items = [json.loads(x) for x in (self.root / result["sample_cache"] / "train.jsonl").read_text().splitlines()]
        for sample in items:
            self.assertEqual(sample["input_ids"][0], tokenizer.cls_token_id)
            self.assertEqual(sample["input_ids"][-1], tokenizer.sep_token_id)
            self.assertLessEqual(len(sample["input_ids"]), 32)
        samples = MaskedSamples(items, tokenizer, .15, 123, training=True)
        stable = MaskedSamples(items, tokenizer, .15, 123, training=False)
        before = stable[1]
        initial = samples[1]
        samples.set_epoch(1)
        stable.set_epoch(1)
        self.assertNotEqual(initial, samples[1])
        self.assertEqual(before, stable[1])
        self.assertEqual(before, MaskedSamples(items, tokenizer, .15, 123, training=False)[1])
        for i in range(len(samples)):
            row = samples[i]
            self.assertEqual((row["labels"][0], row["labels"][-1]), (-100, -100))
            self.assertTrue(any(y != -100 for y in row["labels"]))
            for x, y, original in zip(row["input_ids"], row["labels"], items[i]["input_ids"], strict=True):
                if y == -100:
                    self.assertEqual(x, original)
                else:
                    self.assertNotIn(y, tokenizer.all_special_ids)
                    self.assertEqual(y, original)

    def test_train_restore_continue_evaluate_and_reload_encoder(self):
        import torch
        from transformers import AutoConfig, AutoModelForMaskedLM, AutoTokenizer
        result = self.prepare()
        initial = self.root / result["model_config"]
        config = AutoConfig.from_pretrained(initial, local_files_only=True)
        self.assertEqual(result["objective"], "masked_lm")
        self.assertFalse(config.is_decoder)
        self.assertEqual(result["parameters"], AutoModelForMaskedLM.from_config(config).num_parameters())
        inputs = {"model": {"id": "init", "format": "model_config", "path": result["model_config"]}, "dataset": self.data}
        request = {"stage": "pretrain", "inputs": inputs,
                   "config": {"objective": "masked_lm", "mlm_probability": .25, "sequence_length": 32,
                              "steps": 2, "eval_steps": 2, "save_steps": 1}}
        def train(key, req):
            output = self.root / key
            output.mkdir()
            return run_training(self.root, output, req)
        trained = train("base", request)
        self.assertEqual(trained["objective"], "masked_lm")
        self.assertEqual(trained["sample_source"], "prepared_cache")
        self.assertEqual(trained["effective_config"]["data"]["mlm_probability"], .25)
        base = AutoModelForMaskedLM.from_pretrained(self.root / trained["model"], local_files_only=True).eval()
        ids = torch.tensor([[4, 3, 11, 12]])
        # Future context must affect an earlier position in a bidirectional encoder.
        self.assertFalse(torch.equal(base(ids).logits[0, 1], base(torch.tensor([[4, 3, 11, 13]])).logits[0, 1]))
        restored = train("restored", {**request, "resume_checkpoint": "base/published-checkpoints/checkpoint-1"})
        after = AutoModelForMaskedLM.from_pretrained(self.root / restored["model"], local_files_only=True).eval()
        torch.testing.assert_close(base(ids).logits, after(ids).logits, atol=1e-6, rtol=1e-6)
        inputs["model"] = {"id": "base", "format": "model", "path": trained["model"]}
        continued = train("continued", {"stage": "continue-pretrain", "inputs": inputs,
            "config": {"steps": 1, "sequence_length": 24, "eval_strategy": "no", "training_method": "lora"}})
        self.assertEqual(continued["objective"], "masked_lm")
        self.assertEqual(continued["sample_source"], "tokenized_on_worker")
        target = self.root / "eval"
        target.mkdir()
        report = evaluate(self.root, target, {"inputs": {**inputs, "baseline": inputs["model"]},
            "config": {"metric": "masked_lm", "sequence_length": 32, "seed": 27, "mlm_probability": .2}})
        self.assertEqual(report["metrics"], report["baseline"]["metrics"])
        self.assertGreater(report["metrics"]["masked_tokens"], 0)
        self.assertTrue(math.isfinite(report["metrics"]["masked_loss"]))
        self.assertLessEqual(report["metrics"]["masked_accuracy"], 1)
        self.assertEqual(report["primary_metric"], "masked_accuracy")
        from traincloud.model_import import unpack_model
        unpacked = self.root / "export"
        unpacked.mkdir()
        unpack_model(self.root / report["export"], unpacked)
        self.assertIsNotNone(AutoTokenizer.from_pretrained(unpacked).mask_token_id)
        exported = AutoModelForMaskedLM.from_pretrained(unpacked, local_files_only=True).eval()
        torch.testing.assert_close(base(ids).logits, exported(ids).logits)
        for stage in ("sft", "grpo", "evaluate"):
            with self.subTest(stage=stage), self.assertRaisesRegex(ValueError, "masked_lm"):
                {"sft": run_training, "grpo": run_grpo, "evaluate": evaluate}[stage](
                    self.root, target, {"stage": stage, "inputs": inputs,
                                        "config": {"rewards":[{"type":"unique_characters"}]} if stage == "grpo" else {}})

    def test_decoder_does_not_silently_accept_mlm_options(self):
        model = {"id": "causal-bert", "format": "model", "path": publish(self.root, *bundle("micro-bert"))}
        for options in ({"objective": "masked_lm"}, {"mlm_probability": .2}):
            with self.assertRaisesRegex(ValueError, "masked_lm"):
                run_training(self.root, self.root, {"stage": "continue-pretrain", "inputs": {"dataset": self.data, "model": model},
                                                   "config": options})
        with self.assertRaises(ValueError):
            StageRequest(stage="pretrain", config={"objective": "causal_lm", "mlm_probability": .5})
        with self.assertRaises(ValueError):
            StageRequest(stage="pretrain", config={"mlm_probability": 0})

    def test_standard_wordpiece_vocabulary_can_be_uploaded_and_exported(self):
        from test_model_import import ModelImportTests
        from traincloud.model_import import unpack_model
        from transformers import AutoTokenizer, BertConfig, BertForMaskedLM
        vocab = b"[PAD]\n[UNK]\n[CLS]\n[SEP]\n[MASK]\nthe\ncat\n"
        model = BertForMaskedLM(BertConfig(vocab_size=7, hidden_size=16, intermediate_size=32,
                                          num_attention_heads=2, num_hidden_layers=1))
        model.save_pretrained(self.root / "source")
        files = {p.name: p.read_bytes() for p in (self.root / "source").iterdir()}
        archive = ModelImportTests().make_archive(self.root, {**files, "vocab.txt":vocab})
        path = self.root / "upload"
        path.mkdir()
        unpack_model(archive, path)
        self.assertEqual(AutoTokenizer.from_pretrained(path, local_files_only=True).encode("the cat"), [2,5,6,3])
        (self.root / "test.jsonl").write_text('{"text":"the cat"}\n')
        report = evaluate(self.root, self.root, {"config":{"metric":"masked_lm"}, "inputs":{
            "model":{"id":"encoder","format":"model","path":"upload"},
            "dataset":{"id":"prepared","format":"prepared_dataset","path":"."}}})
        exported = self.root / "exported"
        exported.mkdir()
        unpack_model(self.root / report["export"], exported)
        self.assertEqual((exported / "vocab.txt").read_bytes(), vocab)

    def test_hub_import_validates_the_actual_encoder_head_and_tokenizer(self):
        from types import SimpleNamespace
        from transformers import AutoConfig, AutoModelForMaskedLM
        from traincloud.huggingface_import import import_model
        source = self.root / self.prepare()["model_config"]
        model = AutoModelForMaskedLM.from_config(AutoConfig.from_pretrained(source))
        model.save_pretrained(source)
        siblings = [SimpleNamespace(rfilename=p.name, size=p.stat().st_size) for p in source.iterdir()]
        dest = self.root / "imported"
        dest.mkdir()
        def copy(repo, name, *, local_dir, **kwargs):
            import shutil
            return shutil.copy(source / name, local_dir)
        with patch("huggingface_hub.HfApi.model_info", return_value=SimpleNamespace(siblings=siblings,sha="a"*40)), \
                patch("huggingface_hub.hf_hub_download", copy):
            result = import_model(self.root, dest, {"repo_id":"demo/encoder"})
        self.assertEqual(result["objective"], "masked_lm")
        self.assertEqual(result["parameters"], model.num_parameters())
        from traincloud.output_validation import commit_output, verify_output
        args = self.root, dest, "import-model", {}, result, {}
        commit_output(*args)
        verify_output(*args)


@unittest.skipUnless(test_auth_api.TEST_DSN, "Requires a PostgreSQL test database")
class MaskedApiTests(unittest.TestCase):
    def test_wordpiece_direct_download_roundtrip(self):
        from test_model_import import ModelImportTests
        from traincloud.model_import import unpack_model
        from transformers import AutoTokenizer, BertConfig, BertForMaskedLM
        import torch
        with TemporaryDirectory() as d:
            root = Path(d)
            source = root / "source"
            model = BertForMaskedLM(BertConfig(vocab_size=7, hidden_size=16, intermediate_size=32,
                                              num_attention_heads=2, num_hidden_layers=1)).eval()
            model.save_pretrained(source, max_shard_size="8KB")
            (source / "vocab.txt").write_bytes(b"[PAD]\n[UNK]\n[CLS]\n[SEP]\n[MASK]\nthe\ncat\n")
            archive = ModelImportTests().make_archive(root, {p.name:p.read_bytes() for p in source.iterdir()})
            uploaded = self.client.post("/api/models", content=archive.read_bytes())
            self.assertEqual(uploaded.status_code, 201, uploaded.text)
            response = self.client.get("/api/asset-versions/" + uploaded.json()["version_id"] + "/download")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(self.client.post("/api/models", content=response.content).status_code, 201)
            archive.write_bytes(response.content)
            target = root / "unpacked"
            target.mkdir()
            unpack_model(archive, target)
            ids = AutoTokenizer.from_pretrained(target, local_files_only=True).encode("the cat")
            self.assertEqual(ids, [2,5,6,3])
            restored = BertForMaskedLM.from_pretrained(target, local_files_only=True).eval()
            tensor = torch.tensor([ids])
            torch.testing.assert_close(restored(tensor).logits, model(tensor).logits)

    drop_schema = staticmethod(test_auth_api.AuthApiTests.drop_schema)
    bootstrap = test_auth_api.AuthApiTests.bootstrap
    login = test_auth_api.AuthApiTests.login
    create_user = test_auth_api.AuthApiTests.create_user
    setUp = test_asset_handoff.HandoffTests.setUp
    seed = test_asset_handoff.HandoffTests.seed

    def test_uploaded_encoder_cannot_be_used_for_generation_or_as_causal_baseline(self):
        from test_model_import import ModelImportTests
        with TemporaryDirectory() as d:
            archive = ModelImportTests().make_archive(Path(d), {"config.json": b'{"model_type":"bert"}',
                                "tokenizer.json": b'{}', "model.safetensors": b"fixture"})
            response = self.client.post("/api/models", content=archive.read_bytes(),
                                        headers={"Content-Type":"application/gzip"})
        self.assertEqual(response.status_code, 201, response.text)
        version = response.json()["version_id"]
        dataset = self.seed("prepared_dataset")
        for inputs in ({"dataset":dataset, "model":version},
                       {"dataset":dataset, "model":self.seed("model"), "baseline":version}):
            response = self.client.post("/api/tasks", json={"stage":"evaluate", "inputs":inputs})
            self.assertEqual(response.status_code, 422, response.text)

    def test_rejects_incompatible_stage_in_same_atomic_queue(self):
        self.assertIn("bert_mlm", {r["engine"] for r in self.client.get("/api/gallery").json()["architectures"]})
        dataset = self.seed("prepared_dataset")
        tasks = [{"stage": "prepare-model", "config": {"architecture": "bert_mlm"}, "inputs": {"dataset": dataset}},
                 {"stage": "pretrain", "inputs": {"dataset": dataset, "model": {"task_index": 0}}},
                 {"stage": "continue-pretrain", "inputs": {"dataset": dataset, "model": {"task_index": 1}}}]
        for stage in ("grpo", "sft", "evaluate"):
            invalid = {"stage": stage, "inputs": {"model": {"task_index": 2}, "dataset": dataset}}
            if stage == "grpo":
                invalid["config"] = {"rewards": [{"type": "unique_characters"}]}
            response = self.client.post("/api/experiments", json={"name": "incompatible", "tasks": [*tasks, invalid]})
            self.assertEqual(response.status_code, 422, response.text)
            self.assertIn("masked_lm", response.text)
        self.assertEqual(self.client.get("/api/experiments").json(), [])
        tasks.append({"stage": "evaluate", "config": {"metric": "masked_lm"},
                      "inputs": {"model": {"task_index": 2}, "dataset": dataset}})
        response = self.client.post("/api/experiments", json={"name": "mlm", "tasks": tasks})
        self.assertEqual(response.status_code, 201, response.text)
