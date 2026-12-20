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

    def test_import_uses_saved_resources_at_job_creation(self):
        with patch.dict(os.environ, TRAIN_DEVICE="cpu"):
            path = "/api/imports/huggingface/model?container_profile=compute"
            response = self.client.post(path, json={"repo_id": "owner/model"})
        self.assertEqual(response.status_code, 202, response.text)
        identifier = response.json()["id"]
        batch = Mock()
        batch.read_namespaced_job.side_effect = ApiException(status=404)
        batch.create_namespaced_job.return_value.metadata.uid = "import-job"
        settings = JobSettings("demo", "worker", "shared", "", train_device="cpu",
                               node_selector={"pool": "cpu"}, training_image="trainer")
        controller = Controller(app.state.database, batch, None, settings, Path(os.environ["ARTIFACT_ROOT"]), [])
        with patch.dict(os.environ, CONTAINER_PROFILES=""):
            controller.reconcile(UUID(identifier))
        pod = batch.create_namespaced_job.call_args.args[1]["spec"]["template"]["spec"]
        self.assertEqual(pod["containers"][0]["resources"], {
            "requests": {"cpu": "1500m", "memory": "3Gi"}, "limits": {"cpu": "2", "memory": "3Gi"}})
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

    def test_profile_catalog_respects_disabled_stages_and_devices(self):
        with patch.dict(os.environ, ENABLED_STAGES="sft,prepare-data", TRAIN_DEVICE="cuda", GPU_RESOURCE=""):
            profiles = self.client.get("/api/container-profiles").json()
            self.assertEqual(profiles["sft"], [])
            self.assertEqual(profiles["import-model"], [])
            self.assertIsNone(profiles["prepare-data"][0]["gpu_resource"])
            response = self.client.post("/api/imports/huggingface/model", json={"repo_id": "owner/model"})
            self.assertEqual(response.status_code, 422)
            response = self.client.post("/api/pipelines", json={"name": "p", "stages": [{"stage": "sft"}]})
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
