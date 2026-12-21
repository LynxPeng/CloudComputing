import os
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import UUID

from kubernetes.client.exceptions import ApiException

import test_auth_api
from traincloud.api import app
from traincloud.controller import Controller
from traincloud.jobs import JobSettings


@unittest.skipUnless(test_auth_api.TEST_DSN, 'Requires PostgreSQL')
class HubApiTests(unittest.TestCase):
    drop_schema = staticmethod(test_auth_api.AuthApiTests.drop_schema)
    bootstrap = test_auth_api.AuthApiTests.bootstrap
    login = test_auth_api.AuthApiTests.login
    create_user = test_auth_api.AuthApiTests.create_user

    def setUp(self):
        test_auth_api.AuthApiTests.setUp(self)
        self.bootstrap()
        self.login('admin')
        self.create_user('owner')
        self.create_user('other')
        self.login('owner')

    def test_import_lifecycle_and_owner_scope(self):
        response = self.client.post('/api/imports/huggingface/model', json={'repo_id':'owner/model'})
        self.assertEqual(response.status_code, 202, response.text)
        identifier = response.json()['id']
        detail = self.client.get('/api/imports/' + identifier)
        self.assertEqual(detail.status_code, 200, detail.text)
        self.assertIsNone(detail.json()['progress'])
        self.assertEqual(detail.json()['stage'], 'import-model')
        data = self.client.post('/api/imports/huggingface/dataset', json={
            'repo_id':'owner/data', 'fields':{'prompt':'question'}, 'splits':{'train':'train'}})
        self.assertEqual(data.status_code, 202, data.text)
        self.login('other')
        self.assertEqual(self.client.get('/api/imports/' + identifier).status_code, 404)

    def test_custom_resources_are_locked_and_enforced_on_a_single_worker(self):
        def node(cpu, memory, disk, label="cpu"):
            return {"metadata": {"labels": {"pool": label}}, "status": {"allocatable": {
                "cpu": cpu, "memory": memory, "ephemeral-storage": disk}}}
        nodes = [node("1650m", "7Gi", "12Gi"), node("3650m", "6Gi", "8Gi"), node("8", "32Gi", "100Gi", "other")]
        self.enterContext(patch.dict(os.environ, TRAIN_DEVICE="cpu", CPU_NODE_SELECTOR='{"pool":"cpu"}'))
        self.enterContext(patch("traincloud.infrastructure.worker_nodes", return_value=nodes))
        caps = self.client.get("/api/container-capacity").json()["sft"]
        self.assertEqual(caps["capacities"], [{"cpu_cores": 1, "memory_mib": 7168, "disk_mib": 12288},
                                              {"cpu_cores": 3, "memory_mib": 6144, "disk_mib": 8192}])
        resources = {"cpu_cores": 2, "memory_mib": 3584, "disk_mib": 5120}
        path = "/api/imports/huggingface/model"
        body = {"repo_id": "owner/model", "resources": resources}
        for invalid in [{"cpu_cores": value} for value in (0, -1, 1.5, True, "2", 4)] + [
            {"memory_mib": 7168}, {"disk_mib": 9000}, {"disk_mib": -1}, {"memory_mib": 0}, {"gpu": 1}
        ]:
            with self.subTest(invalid=invalid):
                result = self.client.post(path, json={**body, "resources": {**resources, **invalid}})
                self.assertEqual(result.status_code, 422)
        result = self.client.post(path, json=body)
        self.assertEqual(result.status_code, 202, result.text)
        task = result.json()["id"]
        detail = self.client.get("/api/tasks/" + task).json()
        self.assertNotIn("resources", detail["config"])
        self.assertEqual(detail["resources"]["disk_mib"], 5120)
        batch = Mock()
        batch.read_namespaced_job.side_effect = ApiException(status=404)
        batch.create_namespaced_job.return_value.metadata.uid = "custom-job"
        settings = JobSettings("demo", "worker", "shared", "", train_device="cpu", node_selector={"pool": "cpu"})
        Controller(app.state.database, batch, None, settings, Path(os.environ["ARTIFACT_ROOT"]), []).reconcile(UUID(task))
        worker = batch.create_namespaced_job.call_args.args[1]["spec"]["template"]["spec"]["containers"][0]
        for key in ("requests", "limits"):
            self.assertEqual(worker["resources"][key], {"cpu": "2", "memory": "3584Mi", "ephemeral-storage": "5120Mi"})
        self.assertIn({"name": "OMP_NUM_THREADS", "value": "2"}, worker["env"])

    def test_import_uses_saved_resources_at_job_creation(self):
        resources = {"cpu_cores": 2, "memory_mib": 3072, "disk_mib": 4096}
        with patch.dict(os.environ, TRAIN_DEVICE="cpu"):
            response = self.client.post("/api/imports/huggingface/model",
                                        json={"repo_id": "owner/model", "resources": resources})
        self.assertEqual(response.status_code, 202, response.text)
        identifier = response.json()["id"]
        batch = Mock()
        batch.read_namespaced_job.side_effect = ApiException(status=404)
        batch.create_namespaced_job.return_value.metadata.uid = "import-job"
        settings = JobSettings("demo", "worker", "shared", "", train_device="cpu",
                               node_selector={"pool": "cpu"}, training_image="trainer")
        controller = Controller(app.state.database, batch, None, settings, Path(os.environ["ARTIFACT_ROOT"]), [])
        controller.reconcile(UUID(identifier))
        pod = batch.create_namespaced_job.call_args.args[1]["spec"]["template"]["spec"]
        expected = {"cpu": "2", "memory": "3072Mi", "ephemeral-storage": "4096Mi"}
        self.assertEqual(pod["containers"][0]["resources"], {"requests": expected, "limits": expected})
        self.assertEqual(pod["containers"][0]["image"], "trainer")
        self.assertEqual(pod["nodeSelector"], {"pool": "cpu"})
        with app.state.database.connect() as connection:
            connection.execute("UPDATE run SET status='failed' WHERE id=%s", (identifier,))
        retry = self.client.post(f"/api/tasks/{identifier}/retry?resume=false")
        self.assertEqual(retry.status_code, 202, retry.text)
        controller.reconcile(UUID(identifier))
        retried = batch.create_namespaced_job.call_args.args[1]
        self.assertTrue(retried["metadata"]["name"].endswith("-a2"))
        self.assertEqual(retried["spec"]["template"]["spec"]["containers"][0]["resources"],
                         pod["containers"][0]["resources"])

    def test_capacity_catalog_respects_disabled_stages_and_devices(self):
        with patch.dict(os.environ, ENABLED_STAGES="sft,prepare-data", TRAIN_DEVICE="cuda", GPU_RESOURCE=""):
            caps = self.client.get("/api/container-capacity").json()
            self.assertNotIn("sft", caps)
            self.assertNotIn("import-model", caps)
            self.assertIsNone(caps["prepare-data"]["gpu_resource"])
            response = self.client.post("/api/imports/huggingface/model", json={"repo_id": "owner/model"})
            self.assertEqual(response.status_code, 422)
            raw = self.client.post("/api/datasets", content=b'{"text":"hello"}\n').json()["version_id"]
            response = self.client.post("/api/experiments", json={
                "name": "p", "tasks": [{"stage": "prepare-data", "inputs": {"source": raw}},
                                       {"stage": "sft", "inputs": {"dataset": {"task_index": 0}, "model": raw}}],
            })
            self.assertEqual(response.status_code, 422)

    def test_schema_and_rejections(self):
        schema = self.client.get('/api/training/config-schema/continue-pretrain').json()['schema']
        self.assertFalse(schema['additionalProperties'])
        for stage, config in [('sft', {'text_field':'body'}), ('pretrain', {'lora_rank':8}),
                              ('grpo', {'eval_steps':2}), ('pretrain', {'steps':True})]:
            result = self.client.post('/api/tasks', json={'stage':stage, 'config':config})
            self.assertEqual(result.status_code, 422, result.text)
        result = self.client.post('/api/imports/huggingface/model', json={'repo_id':'owner/model', 'token':'not-supported'})
        self.assertEqual(result.status_code, 422)
        result = self.client.post('/api/imports/huggingface/dataset', json={'repo_id':'owner/data', 'streaming':True})
        self.assertEqual(result.status_code, 422)
