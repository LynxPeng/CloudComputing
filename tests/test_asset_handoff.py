import io
import tarfile
import unittest
from pathlib import Path
from uuid import UUID, uuid4

import test_auth_api
from traincloud import catalog
from traincloud.api import app


@unittest.skipUnless(test_auth_api.TEST_DSN, 'Requires a PostgreSQL test database')
class HandoffTests(unittest.TestCase):
    drop_schema = staticmethod(test_auth_api.AuthApiTests.drop_schema)
    bootstrap = test_auth_api.AuthApiTests.bootstrap
    login = test_auth_api.AuthApiTests.login
    create_user = test_auth_api.AuthApiTests.create_user

    def setUp(self):
        test_auth_api.AuthApiTests.setUp(self)
        self.bootstrap()
        self.login('admin')
        self.owner = self.create_user('owner')['id']
        self.create_user('outsider')
        self.login('owner')

    def seed(self, format, *, run_id=None, step=None, asset_id=None):
        import os
        root = Path(os.environ['ARTIFACT_ROOT'])
        vid = uuid4()
        path = root / str(vid)
        if format == 'report':
            path.write_text('{"metrics":{"loss":1.25}}')
        else:
            path.mkdir()
            for name, content in {'config.json': '{}', 'model.safetensors': 'weights',
                                  'tokenizer.json': '{}', 'optimizer.pt': 'private state'}.items():
                (path / name).write_text(content)
        with app.state.database.connect() as connection:
            catalog.add_version(connection, asset_id=asset_id or vid, version_id=vid,
                                owner_id=self.owner, kind='report' if format == 'report' else
                                'dataset' if 'dataset' in format else 'model', name='fixture',
                                format=format, path=path.relative_to(root).as_posix(),
                                run_id=run_id, attempt=1 if run_id else None, step=step)
        return str(vid)

    def checkpoint(self, step=3):
        dataset, model = self.seed('prepared_dataset'), self.seed('model')
        response = self.client.post('/api/tasks', json={'stage': 'sft', 'config': {'steps': 10},
                                   'inputs': {'dataset': dataset, 'model': model}})
        self.assertEqual(response.status_code, 202, response.text)
        return self.seed('checkpoint', run_id=UUID(response.json()['id']), step=step)

    def test_container_profiles_queue_resume_and_workflow(self):
        import os
        from unittest.mock import patch

        with patch.dict(os.environ, TRAIN_DEVICE="cpu", CONTAINER_PROFILES="standard,compute"):
            profiles = self.client.get("/api/container-profiles").json()
            self.assertEqual([p["id"] for p in profiles["sft"]], ["standard", "compute"])
            self.assertEqual(profiles["prepare-data"][0]["memory_limit"], "1024Mi")
            self.assertEqual(profiles["sft"][0]["memory_limit"], "1792Mi")
            checkpoint = self.checkpoint()
            queue = self.client.post("/api/experiments", json={"name": "queue"}).json()["id"]
            path = f"/api/experiments/{queue}/tasks"
            payload = {"stage": "sft", "resume_checkpoint_id": checkpoint}
            for invalid in ("memory", "unknown", {"cpu": "100"}):
                self.assertEqual(self.client.post(path, json={**payload, "container_profile": invalid}).status_code, 422)
            task = self.client.post(path, json={**payload, "container_profile": "compute"})
            self.assertEqual(task.status_code, 202, task.text)
            detail = self.client.get("/api/tasks/" + task.json()["id"]).json()
            self.assertEqual(detail["container_profile"], profiles["sft"][1])
            self.assertEqual(detail["config"], {"steps": 10})
            stages = [{"stage": "prepare-data"}, {"stage": "sft", "container_profile": "compute"}]
            workflow = self.client.post("/api/pipelines", json={"name": "mixed", "stages": stages})
            runs = self.client.get("/api/pipelines/" + workflow.json()["id"]).json()["runs"]
            self.assertEqual([r["container_profile"] for r in runs], [profiles["prepare-data"][0], profiles["sft"][1]])

    def test_custom_resources_for_queued_resume_and_workflow(self):
        resources = {"cpu_cores": 1, "memory_mib": 2560, "disk_mib": 1536}
        task = {"stage": "sft", "resume_checkpoint_id": self.checkpoint(), "resources": resources}
        queue = self.client.post("/api/experiments", json={"name": "queue"}).json()["id"]
        path = f"/api/experiments/{queue}/tasks"
        self.assertEqual(self.client.post(path, json={**task, "container_profile": "compute"}).status_code, 422)
        submitted = self.client.post(path, json=task)
        self.assertEqual(submitted.status_code, 202, submitted.text)
        row = self.client.get("/api/tasks/" + submitted.json()["id"]).json()
        self.assertEqual(row["container_profile"]["memory_limit"], "2560Mi")
        self.assertEqual(row["config"], {"steps": 10})
        stages = [{"stage": "prepare-data", "resources": resources},
                  {"stage": "sft", "resources": {**resources, "cpu_cores": 3}}]
        result = self.client.post("/api/pipelines", json={"name": "mixed", "stages": stages})
        runs = self.client.get("/api/pipelines/" + result.json()["id"]).json()["runs"]
        self.assertEqual([r["container_profile"]["cpu_limit"] for r in runs], ["1", "3"])
        self.assertIsNone(runs[0]["container_profile"]["gpu_resource"])
        self.assertEqual(runs[1]["container_profile"]["gpu_resource"], "nvidia.com/gpu")

    def test_flat_versions_filter_pagination_and_isolation(self):
        first = self.seed('prepared_dataset')
        second = self.seed('prepared_dataset', asset_id=UUID(first))
        self.seed('model')
        response = self.client.get('/api/asset-versions?kind=dataset&format=prepared_dataset&limit=1')
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()[0]['id'], second)
        self.assertEqual(response.json()[0]['asset_kind'], 'dataset')
        self.assertEqual(response.json()[0]['asset_name'], 'fixture')
        self.assertEqual(self.client.get('/api/asset-versions?format=prepared_dataset&offset=1').json()[0]['id'], first)
        self.assertEqual(self.client.get('/api/assets?kind=dataset').json()[0]['latest_format'], 'prepared_dataset')
        self.login('outsider')
        self.assertEqual(self.client.get('/api/asset-versions').json(), [])

    def test_checkpoint_resume_metadata_matches_submission(self):
        for step, eligible in [(3, True), (10, False)]:
            vid = self.checkpoint(step)
            row = self.client.get('/api/asset-versions/' + vid).json()
            self.assertEqual(row.get('source_stage'), 'sft')
            self.assertEqual(row.get('source_total_steps'), 10)
            self.assertIs(row.get('can_full_resume'), eligible)
            listed = self.client.get('/api/assets/' + row['asset_id']).json()['versions'][0]
            self.assertIs(listed['can_full_resume'], eligible)
            submitted = self.client.post('/api/tasks', json={'stage': 'sft', 'resume_checkpoint_id': vid})
            self.assertEqual(submitted.status_code, 202 if eligible else 422)
        orphan = self.seed('checkpoint', step=1)
        self.assertFalse(self.client.get('/api/asset-versions/' + orphan).json()['can_full_resume'])
        self.assertEqual(self.client.post('/api/tasks', json={'stage': 'sft', 'resume_checkpoint_id': orphan}).status_code, 422)

    def test_experiment_summary_and_consumer_context(self):
        source = self.client.post('/api/datasets', content=b'{"text":"hello"}\n').json()['asset_version_id']
        queue = self.client.post('/api/experiments', json={'name': 'queue name'}).json()['id']
        self.client.post(f'/api/experiments/{queue}/tasks', json={'stage': 'prepare-data', 'inputs': {'source': source}})
        response = self.client.get('/api/experiments?mode=queue').json()
        self.assertEqual(response[0].get('mode'), 'queue')
        self.assertEqual(response[0]['task_count'], 1)
        self.assertEqual(response[0]['succeeded_count'], 0)
        self.assertEqual(self.client.get('/api/experiments?mode=workflow').json(), [])
        consumer = self.client.get('/api/asset-versions/' + source).json()['consumers'][0]
        self.assertEqual(consumer['status'], 'waiting')
        self.assertEqual(consumer['experiment_name'], 'queue name')

    def test_promote_keeps_storage_and_lineage_and_owner_boundary(self):
        checkpoint = self.checkpoint()
        response = self.client.post(f'/api/asset-versions/{checkpoint}/promote', json={'name': 'chosen-model'})
        self.assertEqual(response.status_code, 201, response.text)
        promoted = response.json()
        self.assertEqual(promoted['format'], 'model')
        self.assertEqual(promoted['metadata']['promoted_from_version_id'], checkpoint)
        self.assertFalse(promoted['can_full_resume'])
        with app.state.database.connect() as connection:
            old = catalog.version(connection, checkpoint, None, internal=True)
            new = catalog.version(connection, promoted['id'], None, internal=True)
            self.assertEqual(old['storage_path'], new['storage_path'])
            self.assertEqual(old['source_run_id'], new['source_run_id'])
        append = self.client.post(f'/api/asset-versions/{checkpoint}/promote', json={'target_asset_id': promoted['asset_id']})
        self.assertEqual(append.status_code, 201, append.text)
        self.assertEqual(append.json()['version'], 2)
        self.login('admin')
        self.assertEqual(self.client.post(f'/api/asset-versions/{checkpoint}/promote', json={}).status_code, 404)
        self.assertEqual(self.client.patch('/api/assets/' + promoted['asset_id'], json={'name': 'changed'}).status_code, 404)
        self.login('outsider')
        self.assertEqual(self.client.post(f'/api/asset-versions/{checkpoint}/promote', json={}).status_code, 404)

    def test_version_download_contents_and_permissions(self):
        checkpoint, report = self.checkpoint(), self.seed('report')
        downloaded = self.client.get(f'/api/asset-versions/{checkpoint}/download')
        self.assertEqual(downloaded.status_code, 200, downloaded.text)
        with tarfile.open(fileobj=io.BytesIO(downloaded.content), mode='r:gz') as archive:
            self.assertEqual(set(archive.getnames()), {'model/config.json', 'model/model.safetensors', 'model/tokenizer.json'})
            self.assertEqual(archive.extractfile('model/model.safetensors').read(), b'weights')
        imported = self.client.post('/api/models', content=downloaded.content,
                                    headers={'Content-Type': 'application/gzip'})
        self.assertEqual(imported.status_code, 201, imported.text)
        response = self.client.get(f'/api/asset-versions/{report}/download')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {'metrics': {'loss': 1.25}})
        self.assertIn('attachment', response.headers['content-disposition'])
        self.login('outsider')
        self.assertEqual(self.client.get(f'/api/asset-versions/{checkpoint}/download').status_code, 404)

    def test_invalid_promotions_filters_and_missing_download(self):
        import os
        checkpoint = self.checkpoint()
        dataset = self.seed('prepared_dataset')
        self.assertEqual(self.client.post(f'/api/asset-versions/{dataset}/promote', json={}).status_code, 422)
        self.assertEqual(self.client.post(f'/api/asset-versions/{checkpoint}/promote',
                         json={'target_asset_id': dataset}).status_code, 422)
        self.assertEqual(self.client.post(f'/api/asset-versions/{checkpoint}/promote',
                         json={'name': 'x', 'target_asset_id': dataset}).status_code, 422)
        self.assertEqual(self.client.get('/api/asset-versions?limit=101').status_code, 422)
        self.assertEqual(self.client.get('/api/asset-versions?format=unknown').status_code, 422)
        self.assertEqual(self.client.get('/api/experiments?mode=unknown').status_code, 422)
        self.assertEqual(self.client.get(f'/api/asset-versions/{dataset}/download').status_code, 422)
        model = self.seed('model')
        (Path(os.environ['ARTIFACT_ROOT']) / model / 'model.safetensors').unlink()
        self.assertEqual(self.client.get(f'/api/asset-versions/{model}/download').status_code, 409)
        report = self.seed('report')
        (Path(os.environ['ARTIFACT_ROOT']) / report).unlink()
        self.assertEqual(self.client.get(f'/api/asset-versions/{report}/download').status_code, 409)
