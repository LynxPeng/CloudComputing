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
                    trained = run_training(root, output, {"stage": stage, "inputs": inputs, "upstream": [],
                                           "config": {"steps": 1, "eval_strategy": "no"}})
                    self.assertEqual(trained["steps"], 1)
                    weights = AutoModelForCausalLM.from_pretrained(root / trained["model"], local_files_only=True)
                    self.assertFalse(torch.equal(model.get_input_embeddings().weight, weights.get_input_embeddings().weight))
                    result = evaluate(root, output, {"inputs": inputs, "upstream": [], "config": {}})
                    self.assertTrue(math.isfinite(result["metrics"]["perplexity"]))
                    self.assertTrue((root / result["export"]).is_file())


@unittest.skipUnless(test_auth_api.TEST_DSN, "Requires a PostgreSQL test database")
class ExampleApiTests(unittest.TestCase):
    setUp = test_auth_api.AuthApiTests.setUp
    drop_schema = staticmethod(test_auth_api.AuthApiTests.drop_schema)
    bootstrap = test_auth_api.AuthApiTests.bootstrap
    login = test_auth_api.AuthApiTests.login
    create_user = test_auth_api.AuthApiTests.create_user

    def test_use_pin_download_and_isolation(self):
        self.assertEqual(self.client.get("/api/examples").status_code, 401)
        self.bootstrap()
        self.login("admin")
        self.create_user("alice")
        self.create_user("bob")
        self.login("alice")
        items = {item["id"]: item for item in self.client.get("/api/examples").json()}
        self.assertEqual(set(items), {"nano-gpt", "micro-bert", "addition", "tiny-shakespeare"})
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
