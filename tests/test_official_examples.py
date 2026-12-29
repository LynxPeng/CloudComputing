import hashlib
import importlib.util
import io
import json
import math
import os
from pathlib import Path
import shutil
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
from concurrent.futures import ThreadPoolExecutor

from fastapi import HTTPException

from deploy.ci.pack_examples import pack
import test_auth_api
from traincloud import official_examples as examples
from traincloud.evaluation import evaluate
from traincloud.training import run_training


class ExampleTests(unittest.TestCase):
    @patch.dict(os.environ, TRAIN_DEVICE="cpu", HF_HUB_OFFLINE="1")
    def test_masked_example_loads_as_a_distinct_offline_encoder(self):
        from transformers import AutoTokenizer, AutoModelForMaskedLM
        from traincloud.masked_lm import check_tokenizer
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            item, files = examples.bundle("micro-bert-mlm")
            path = examples.publish(root, item, files)
            model, info = AutoModelForMaskedLM.from_pretrained(root / path, local_files_only=True,
                                                              output_loading_info=True)
            tokenizer = AutoTokenizer.from_pretrained(root / path, local_files_only=True)
            check_tokenizer(tokenizer)
            self.assertEqual(len(tokenizer), model.config.vocab_size)
            self.assertEqual(item.metadata["parameters"], model.num_parameters())
            self.assertEqual(item.metadata["objective"], "masked_lm")
            self.assertFalse(model.config.is_decoder or info["missing_keys"])
            self.assertEqual(tokenizer.encode("play")[0], tokenizer.cls_token_id)
            self.assertEqual(tokenizer.encode("play")[-1], tokenizer.sep_token_id)
            data = examples.publish(root, *examples.bundle("wikitext-2"))
            report = evaluate(root, root, {"config":{"metric":"masked_lm"}, "inputs":{
                "model":{"id":"masked","format":"model","path":path},
                "dataset":{"id":"text","format":"prepared_dataset","path":data}}})
            self.assertGreater(report["metrics"]["masked_tokens"], 0)
            self.assertTrue(math.isfinite(report["metrics"]["masked_loss"]))

    def test_official_sample_splits_are_disjoint_and_match_pinned_import_configs(self):
        from traincloud.huggingface_import import DatasetImport
        for key, required, scoring in [
            ("tiny-stories", {"text"}, "validation"), ("wikitext-2", {"text"}, "test"),
            ("wikipedia-zh", {"text", "title"}, "test"), ("gsm8k", {"question","answer","prompt","completion"}, "test"),
            ("mmlu", {"question","choices","answer","subject"}, "test"),
            ("ceval", {"question","A","B","C","D","answer"}, "validation"),
        ]:
            with self.subTest(key=key):
                self.assertIn(key, examples.DATASETS)
                item, files = examples.bundle(key)
                cfg = DatasetImport.model_validate(item.metadata["import_config"])
                self.assertRegex(cfg.revision, "^[a-f0-9]{40}$")
                self.assertEqual(cfg.revision, item.metadata["source"]["resolved_revision"])
                self.assertTrue(item.metadata["source"]["license"])
                self.assertEqual(item.metadata["source"]["example_id"], key)
                self.assertTrue(required <= set(cfg.fields))
                self.assertGreater(item.metadata["counts"][scoring], 0)
                self.assertGreater(item.metadata["counts"]["train"], 0)
                seen = set()
                for split in examples.SPLITS:
                    rows = [json.loads(line) for line in files[split + ".jsonl"].splitlines()]
                    self.assertEqual(len(rows), item.metadata["counts"][split])
                    for row in rows:
                        self.assertTrue(all(row[k] != "" for k in required))
                        question = row.get("question", row.get("text"))
                        self.assertNotIn(question, seen)
                        seen.add(question)
                        if key == "gsm8k":
                            self.assertIn("####", row["answer"])
                        if key == "ceval":
                            self.assertIn(row["answer"], ["A","B","C","D"])
                        if key == "mmlu":
                            self.assertIn(row["answer"], range(4))

    @patch.dict(os.environ, TRAIN_DEVICE="cpu", HF_HUB_OFFLINE="1", GALLERY_HDFS="true")
    def test_gallery_prepare_and_train_from_scratch(self):
        from uuid import uuid4
        from transformers import AutoConfig, AutoModelForCausalLM, AutoTokenizer, set_seed
        from traincloud.gallery import raw_bundle
        from traincloud.prepare_data import prepare_data
        from traincloud.prepare_model import prepare_model
        import torch

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            item, files = raw_bundle("calendar-zh")
            directory = examples.publish(root, item, files, prefix="gallery")
            raw = {"id": str(uuid4()), "path": directory + "/raw.jsonl"}
            dataset = root / "processed"
            dataset.mkdir()
            def copy_source(path, target, digest):
                self.assertEqual(path, f"/traincloud/gallery/{item.revision}.jsonl")
                self.assertEqual(item.revision, digest)
                target.write_bytes(files["raw.jsonl"])
            with patch("traincloud.hdfs.publish") as publish, patch("traincloud.hdfs.download", copy_source):
                result = prepare_data(root, dataset, {"shuffle": False, "fields": {"text": "prompt"}}, raw)
                publish.assert_called_once()
            self.assertEqual(result["source_storage"], "hdfs")
            self.assertEqual(result["counts"], {"train": 294, "test": 36, "validation": 36})
            self.assertEqual(result["preview"][0], {"text": "2024年1月1日是星期几？"})
            data = {"path": "processed", "format": "prepared_dataset", "id": str(uuid4())}
            for arch in ["gpt2", "bert", "llama", "qwen2"]:
                with self.subTest(arch=arch):
                    dest = root / arch
                    dest.mkdir()
                    out = prepare_model(root, dest, {"architecture": arch, "vocab_size": 300,
                        "sequence_length": 32, "shape": {"n_layer": 1, "n_embd": 32, "n_head": 2, "n_positions": 64}}, data)
                    config = AutoConfig.from_pretrained(root / out["model_config"], local_files_only=True)
                    self.assertEqual(config.model_type, arch)
                    tokenizer = AutoTokenizer.from_pretrained(root / out["model_config"], local_files_only=True)
                    self.assertEqual(set(tokenizer("Monday")), {"input_ids", "attention_mask"})
                    if arch == "bert":
                        self.assertTrue(config.is_decoder)
                    set_seed(42)
                    before = AutoModelForCausalLM.from_config(config)
                    self.assertEqual(before.num_parameters(), out["parameters"])
                    inputs = {"dataset": data, "model": {"id": str(uuid4()), "path": out["model_config"], "format": "model_config"}}
                    trained = run_training(root, dest, {"inputs": inputs, "stage": "pretrain",
                        "config": {"steps": 1, "sequence_length": 32, "eval_strategy": "no"}})
                    self.assertEqual(trained["steps"], 1)
                    after = AutoModelForCausalLM.from_pretrained(root / trained["model"], local_files_only=True)
                    self.assertFalse(torch.equal(before.get_input_embeddings().weight, after.get_input_embeddings().weight))

    @patch.dict(os.environ, TRAIN_DEVICE="cpu", HF_HUB_OFFLINE="1")
    def test_grpo_keeps_causal_tokenizer_inputs_on_reload(self):
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer
        from traincloud.grpo import run_grpo

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            source = examples.publish(root, *examples.bundle("nano-gpt"))
            dataset = examples.publish(root, *examples.bundle("addition"))
            original = (root / source / "tokenizer_config.json").read_bytes()
            output = root / "grpo"
            output.mkdir()
            result = run_grpo(root, output, {
                "stage": "grpo",
                "inputs": {"model": {"id": "parent", "path": source, "format": "model"},
                           "dataset": {"id": "instructions", "path": dataset, "format": "prepared_dataset"}},
                "config": {"steps": 1, "max_prompt_length": 32, "max_completion_length": 4,
                           "rewards": [{"type": "exact_match", "target_field": "target", "weight": 1}]},
            })
            self.assertEqual(result["objective"], "causal_lm")
            self.assertEqual((root / source / "tokenizer_config.json").read_bytes(), original)
            model = AutoModelForCausalLM.from_pretrained(root / result["model"], local_files_only=True).eval()
            tokenizer = AutoTokenizer.from_pretrained(root / result["model"], local_files_only=True)
            batch = tokenizer("What is 1 + 4?", return_tensors="pt")
            with torch.inference_mode():
                # A zero segment ID would add GPT-2's word embedding at index 0 to every token.
                expected = model(input_ids=batch.input_ids, attention_mask=batch.attention_mask).logits
                torch.testing.assert_close(model(**batch).logits, expected)

    def test_concurrent_first_use_and_damaged_storage(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            item, files = examples.bundle("addition")
            with ThreadPoolExecutor(max_workers=4) as pool:
                paths = list(pool.map(lambda _: examples.publish(root, item, files), range(8)))
            self.assertEqual(len(set(paths)), 1)
            (root / paths[0] / "train.jsonl").write_bytes(b"")
            with self.assertRaises(HTTPException) as error:
                examples.publish(root, item, files)
            self.assertEqual(error.exception.status_code, 409)

    def test_cloud_package_and_corpus(self):
        with tempfile.TemporaryDirectory() as folder:
            package = Path(folder)
            shutil.copytree(examples.FIXTURES, package / "fixtures")
            for path in examples.FIXTURES.parent.iterdir():
                if path.suffix in {".py", ".sql"} and path.name != "_example_data.py":
                    shutil.copy(path, package)
            packed = pack(package)
            spec = importlib.util.spec_from_file_location("traincloud._example_data", packed)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            with patch.dict(sys.modules, {spec.name: module}), patch.object(examples, "FIXTURES", package / "missing"):
                for path in (package / "fixtures").rglob("*"):
                    if path.is_file():
                        name = path.relative_to(package / "fixtures").as_posix()
                        self.assertEqual(examples.fixture(name), path.read_bytes())
        _, files = examples.bundle("tiny-shakespeare")
        text = "".join(json.loads(row)["text"] for data in files.values() for row in data.splitlines())
        self.assertEqual(hashlib.sha256(text.encode()).hexdigest(), examples.CORPUS_SHA)
        _, instructions = examples.bundle("addition")
        rows = [json.loads(row) for data in instructions.values() for row in data.splitlines()]
        self.assertEqual(len({row["prompt"] for row in rows}), 100)
        self.assertTrue(all(row["target"] == row["completion"] for row in rows))

    @patch.dict(os.environ, TRAIN_DEVICE="cpu", HF_HUB_OFFLINE="1")
    def test_offline_training_export_and_reload(self):
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()

            def use(key):
                item, files = examples.bundle(key)
                path = examples.publish(root, item, files)
                return {"id": key, "path": path, "format": "model" if item.kind == "model" else "prepared_dataset"}

            for name, stage, dataset in [("nano-gpt", "continue-pretrain", "tiny-shakespeare"),
                                         ("micro-bert", "sft", "addition")]:
                with self.subTest(model=name):
                    inputs = {"model": use(name), "dataset": use(dataset)}
                    source = root / inputs["model"]["path"]
                    model = AutoModelForCausalLM.from_pretrained(source, local_files_only=True)
                    self.assertEqual(model.num_parameters(), examples.bundle(name)[0].metadata["parameters"])
                    tokenizer = AutoTokenizer.from_pretrained(source, local_files_only=True)
                    self.assertEqual(tokenizer.decode(tokenizer.encode("where?\n")), "where?\n")
                    if name == "micro-bert":
                        self.assertTrue(model.config.is_decoder)
                    output = root / name
                    output.mkdir()
                    trained = run_training(root, output, {"stage": stage, "inputs": inputs,
                                           "config": {"steps": 1, "eval_strategy": "no"}})
                    self.assertEqual(trained["steps"], 1)
                    weights = AutoModelForCausalLM.from_pretrained(root / trained["model"], local_files_only=True)
                    saved_tokenizer = AutoTokenizer.from_pretrained(root / trained["model"], local_files_only=True)
                    self.assertEqual(set(saved_tokenizer("where?")), {"input_ids", "attention_mask"})
                    self.assertFalse(torch.equal(model.get_input_embeddings().weight, weights.get_input_embeddings().weight))
                    result = evaluate(root, output, {"inputs": inputs, "config": {}})
                    self.assertTrue(math.isfinite(result["metrics"]["perplexity"]))
                    self.assertTrue((root / result["export"]).is_file())


@unittest.skipUnless(test_auth_api.TEST_DSN, "Requires a PostgreSQL test database")
class ExampleApiTests(unittest.TestCase):
    setUp = test_auth_api.AuthApiTests.setUp
    drop_schema = staticmethod(test_auth_api.AuthApiTests.drop_schema)
    bootstrap = test_auth_api.AuthApiTests.bootstrap
    login = test_auth_api.AuthApiTests.login
    create_user = test_auth_api.AuthApiTests.create_user

    def test_gallery_private_raw_and_validation(self):
        self.assertEqual(self.client.get("/api/gallery").status_code, 401)
        self.bootstrap()
        self.login("admin")
        self.create_user("alice")
        self.create_user("bob")
        self.login("alice")
        source = self.client.get("/api/gallery").json()["sources"][0]
        self.assertEqual(self.client.get("/api/assets").json(), [])
        url = "/api/gallery/" + source["id"] + "/use?revision="
        self.assertEqual(self.client.post(url + "old").status_code, 409)
        result = self.client.post(url + source["revision"]).json()
        self.assertEqual(result, self.client.post(url + source["revision"]).json())
        path = "/api/asset-versions/" + result["id"]
        self.assertEqual(self.client.get(path).json()["format"], "raw_dataset")
        task = {"stage": "prepare-data", "inputs": {"source": result["id"]}}
        self.assertEqual(self.client.post("/api/tasks", json=task).status_code, 202)
        invalid = {"stage": "prepare-model", "inputs": {}, "config": {"architecture": "unknown"}}
        self.assertEqual(self.client.post("/api/tasks", json=invalid).status_code, 422)
        self.login("bob")
        self.assertEqual(self.client.get(path).status_code, 404)
        self.assertEqual(self.client.post("/api/tasks", json=task).status_code, 404)
        self.assertNotEqual(result, self.client.post(url + source["revision"]).json())

    def test_use_pin_download_and_isolation(self):
        self.assertEqual(self.client.get("/api/examples").status_code, 401)
        self.bootstrap()
        self.login("admin")
        self.create_user("alice")
        self.create_user("bob")
        self.login("alice")
        items = {item["id"]: item for item in self.client.get("/api/examples").json()}
        self.assertTrue({"nano-gpt", "micro-bert", "micro-bert-mlm", "addition", "tiny-shakespeare",
                         "tiny-stories", "wikitext-2", "wikipedia-zh", "gsm8k", "mmlu", "ceval"} <= set(items))
        self.assertEqual(self.client.get("/api/assets").json(), [])
        self.assertEqual(self.client.post("/api/examples/unknown/use?revision=x").status_code, 404)
        self.assertEqual(self.client.post("/api/examples/nano-gpt/use?revision=old").status_code, 409)

        def use(key):
            response = self.client.post(f"/api/examples/{key}/use", params={"revision": items[key]["revision"]})
            self.assertEqual(response.status_code, 200, response.text)
            return response.json()

        model = use("nano-gpt")
        self.client.patch("/api/assets/" + model["asset_id"], json={"name": "mine"})
        self.assertEqual(model, use("nano-gpt"))
        self.assertEqual(len(self.client.get("/api/asset-versions").json()), 1)
        path = "/api/asset-versions/" + model["id"]
        self.assertEqual(self.client.get(path).json()["name"], "mine")
        tree = self.client.get("/api/model-lineage").json()
        self.assertEqual(tree["nodes"][0]["example_id"], "nano-gpt")
        with tarfile.open(fileobj=io.BytesIO(self.client.get(path + "/download").content)) as archive:
            self.assertIn("model/model.safetensors", archive.getnames())
        inputs = {"model": model["id"], "dataset": use("addition")["id"]}
        task = {"stage": "sft", "inputs": inputs}
        self.assertEqual(self.client.post("/api/tasks", json=task).status_code, 202)
        self.login("bob")
        self.assertEqual(self.client.get(path).status_code, 404)
        self.assertEqual(self.client.post("/api/tasks", json=task).status_code, 404)
        self.assertNotEqual(use("nano-gpt"), model)
        self.assertEqual(len(list(Path(os.environ["ARTIFACT_ROOT"]).glob("examples/nano-gpt/*"))), 1)
