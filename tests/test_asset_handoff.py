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
        if format == "checkpoint":
            path = path / f"checkpoint-{step}"
        if format == 'report':
            path.write_text('{"metrics":{"loss":1.25}}')
        else:
            path.mkdir(parents=True)
            for name, content in {'config.json': '{}', 'model.safetensors': 'weights',
                                  'tokenizer.json': '{}', 'optimizer.pt': 'private state'}.items():
                (path / name).write_text(content)
        with app.state.database.connect() as connection:
            metadata = {}
            if format == "checkpoint":
                from traincloud.artifacts import write_json
                metadata.update(objective="causal_lm", training_method="full")
                write_json(path / "commit.json", {"step": step, **metadata})
                write_json(path / "trainer_state.json", {"global_step": step})
                for name in ("scheduler.pt", "rng_state.pth"):
                    (path / name).write_bytes(b"state")
            if run_id:
                run = connection.execute("SELECT * FROM run WHERE id=%s", (run_id,)).fetchone()
                metadata["input_versions"] = catalog.input_snapshot(connection, run)
            catalog.add_version(connection, asset_id=asset_id or vid, version_id=vid, metadata=metadata,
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

    def test_unified_resources_for_queued_resume_and_atomic_batch(self):
        resources = {"cpu_cores": 1, "memory_mib": 2560, "disk_mib": 1536}
        task = {"stage": "sft", "resume_checkpoint_id": self.checkpoint(), "resources": resources}
        queue = self.client.post("/api/experiments", json={"name": "queue"}).json()["id"]
        path = f"/api/experiments/{queue}/tasks"
        self.assertEqual(self.client.post(path, json={**task, "container_profile": "compute"}).status_code, 422)
        submitted = self.client.post(path, json=task)
        self.assertEqual(submitted.status_code, 202, submitted.text)
        row = self.client.get("/api/tasks/" + submitted.json()["id"]).json()
        self.assertEqual(row["resources"], {**resources, "gpu_resource": "nvidia.com/gpu"})
        self.assertEqual(row["config"], {"steps": 10})

        raw = self.client.post("/api/datasets", content=b'{"text":"hello"}\n').json()["version_id"]
        batch = self.client.post("/api/experiments", json={
            "name": "atomic-batch",
            "tasks": [
                {"stage": "prepare-data", "inputs": {"source": raw}, "resources": resources},
                {"stage": "prepare-model", "inputs": {"dataset": {"task_index": 0}},
                 "resources": {**resources, "cpu_cores": 2}},
                {"stage": "pretrain", "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 1}},
                 "resources": {**resources, "cpu_cores": 3}},
            ],
        })
        self.assertEqual(batch.status_code, 201, batch.text)
        exp = self.client.get("/api/experiments/" + batch.json()["id"]).json()
        tasks = exp["tasks"]
        self.assertEqual([t["resources"]["cpu_cores"] for t in tasks], [1, 2, 3])
        self.assertIsNone(tasks[0]["resources"]["gpu_resource"])
        self.assertIsNone(tasks[1]["resources"]["gpu_resource"])
        self.assertEqual(tasks[2]["resources"]["gpu_resource"], "nvidia.com/gpu")
        # Reject forward or out-of-range task_index atomically
        bad = self.client.post("/api/experiments", json={
            "name": "bad-batch",
            "tasks": [{"stage": "prepare-model", "inputs": {"dataset": {"task_index": 0}}}],
        })
        self.assertEqual(bad.status_code, 422)

    def test_flat_versions_filter_pagination_and_isolation(self):
        first = self.seed('prepared_dataset')
        second = self.seed('prepared_dataset', asset_id=UUID(first))
        self.seed('model')
        response = self.client.get('/api/asset-versions?kind=dataset&format=prepared_dataset&limit=1')
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()[0]['id'], second)
        self.assertEqual(response.json()[0]['kind'], 'dataset')
        self.assertEqual(response.json()[0]['name'], 'fixture')
        self.assertNotIn('asset_name', response.json()[0])
        self.assertNotIn('asset_kind', response.json()[0])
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

    def test_grpo_resume_inherits_rewards_and_retries_keep_the_same_checkpoint(self):
        config = {"steps": 4, "rewards": [{"type": "unique_characters", "weight": 0.5}]}
        task = {"stage": "grpo", "config": config,
                "inputs": {"model": self.seed("model"), "dataset": self.seed("prepared_dataset")}}
        response = self.client.post("/api/tasks", json=task)
        self.assertEqual(response.status_code, 202, response.text)
        run = UUID(response.json()["id"])
        vid = self.seed("checkpoint", run_id=run, step=2)
        restored = self.client.post("/api/tasks", json={"stage": "grpo", "resume_checkpoint_id": vid})
        self.assertEqual(restored.status_code, 202, restored.text)
        self.assertEqual(self.client.get("/api/tasks/" + restored.json()["id"]).json()["config"], config)
        for attempt in (2, 3):
            with app.state.database.connect() as conn:
                conn.execute("UPDATE run SET status='failed' WHERE id=%s", (run,))
            self.assertTrue(self.client.get(f"/api/tasks/{run}").json()["can_retry_resume"])
            response = self.client.post(f"/api/tasks/{run}/retry?resume=true")
            self.assertEqual(response.status_code, 202, response.text)
            with app.state.database.connect() as conn:
                row = conn.execute("SELECT * FROM run WHERE id=%s", (run,)).fetchone()
                self.assertEqual((row["attempt"], row["config"]), (attempt, config))
                self.assertTrue(row["resume_checkpoint"].endswith("/checkpoint-2"))

    def test_failed_final_step_and_damaged_snapshot_cannot_resume(self):
        import os
        for step in (10, 3):
            vid = self.checkpoint(step)
            with app.state.database.connect() as conn:
                row = catalog.version(conn, vid, self.owner, internal=True)
                run = row["source_run_id"]
                conn.execute("UPDATE run SET status='failed' WHERE id=%s", (run,))
            if step == 3:
                (Path(os.environ["ARTIFACT_ROOT"]) / row["storage_path"] / "optimizer.pt").unlink()
            self.assertFalse(self.client.get(f"/api/tasks/{run}").json()["can_retry_resume"])
            self.assertFalse(self.client.get(f"/api/asset-versions/{vid}").json()["can_full_resume"])
            self.assertEqual(self.client.post(f"/api/tasks/{run}/retry?resume=true").status_code, 409)
            self.assertEqual(self.client.post("/api/tasks", json={"stage":"sft","resume_checkpoint_id":vid}).status_code, 422)
            self.assertEqual(self.client.post(f"/api/tasks/{run}/retry?resume=false").status_code, 202)

    def test_experiment_summary_and_consumer_context(self):
        source = self.client.post('/api/datasets', content=b'{"text":"hello"}\n').json()['version_id']
        queue = self.client.post('/api/experiments', json={'name': 'queue name'}).json()['id']
        self.client.post(f'/api/experiments/{queue}/tasks', json={'stage': 'prepare-data', 'inputs': {'source': source}})
        response = self.client.get('/api/experiments').json()
        self.assertEqual(response[0]['task_count'], 1)
        self.assertEqual(response[0]['succeeded_count'], 0)
        consumer = self.client.get('/api/asset-versions/' + source).json()['consumers'][0]
        self.assertEqual(consumer['status'], 'draft')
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

    def test_bpe_model_download_preserves_token_ids_and_logits(self):
        import torch
        from tempfile import TemporaryDirectory
        from transformers import AutoModelForCausalLM, AutoTokenizer
        from test_model_import import ModelImportTests
        from traincloud.model_import import unpack_model
        from traincloud.official_examples import bundle, publish
        with TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            example, files = bundle("nano-gpt")
            original = root / publish(root, example, files)
            archive = ModelImportTests().make_archive(root, files)
            uploaded = self.client.post("/api/models", content=archive.read_bytes())
            self.assertEqual(uploaded.status_code, 201, uploaded.text)
            response = self.client.get(f'/api/asset-versions/{uploaded.json()["version_id"]}/download')
            self.assertEqual(response.status_code, 200)
            self.assertEqual(self.client.post("/api/models", content=response.content).status_code, 201)
            archive.write_bytes(response.content)
            restored = root / "restored"
            restored.mkdir()
            unpack_model(archive, restored)

            def predict(path):
                ids = AutoTokenizer.from_pretrained(path, local_files_only=True).encode("Hello, cloud!")
                model = AutoModelForCausalLM.from_pretrained(path, local_files_only=True).eval()
                with torch.inference_mode():
                    return ids, model(torch.tensor([ids])).logits

            ids, expected = predict(original)
            actual_ids, actual = predict(restored)
            self.assertEqual(ids, actual_ids)
            torch.testing.assert_close(actual, expected)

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
        self.assertEqual(self.client.get(f'/api/asset-versions/{dataset}/download').status_code, 422)
        model = self.seed('model')
        (Path(os.environ['ARTIFACT_ROOT']) / model / 'model.safetensors').unlink()
        self.assertEqual(self.client.get(f'/api/asset-versions/{model}/download').status_code, 409)
        report = self.seed('report')
        (Path(os.environ['ARTIFACT_ROOT']) / report).unlink()
        self.assertEqual(self.client.get(f'/api/asset-versions/{report}/download').status_code, 409)
