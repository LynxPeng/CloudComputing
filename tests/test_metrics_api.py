import json
import os
import unittest
from pathlib import Path
import test_auth_api
from traincloud.artifacts import run_directory


@unittest.skipUnless(test_auth_api.TEST_DSN, 'Requires PostgreSQL')
class MetricsApiTests(unittest.TestCase):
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

    def test_series_paging_attempt_and_owner(self):
        raw = self.client.post('/api/datasets', content=b'{"text":"hello"}\n').json()['version_id']
        task = self.client.post('/api/tasks', json={'stage': 'prepare-data', 'inputs': {'source': raw}}).json()
        run_id = task['id']
        directory = run_directory(Path(os.environ['ARTIFACT_ROOT']), run_id, 1)
        directory.mkdir(parents=True, exist_ok=True)
        lines = [json.dumps({'step': i, 'loss': i}) for i in range(600)]
        lines.append(json.dumps({'step': 600, 'loss': None, 'invalid_metrics': ['loss']}))
        (directory / 'metrics.jsonl').write_text('\n'.join(lines) + '\n')
        endpoint = f'/api/tasks/{run_id}/metrics'
        page = self.client.get(endpoint).json()
        self.assertEqual((len(page["metrics"]), page["metrics"][0]["step"], page["next_cursor"]), (500, 0, 500))
        following = self.client.get(endpoint + "?after=500").json()
        self.assertEqual((len(following["metrics"]), following["metrics"][0]["step"], following["next_cursor"]),
                         (101, 500, 601))
        first = self.client.get(endpoint + '?after=0&limit=10&attempt=1').json()
        self.assertEqual(first['next_cursor'], 10)
        self.assertEqual(first['metrics'][0]['step'], 0)
        series = self.client.get(endpoint + '/series?keys=loss&max_points=20').json()
        self.assertEqual(series['series']['loss']['count'], 600)
        self.assertEqual(series['series']['loss']['points'][0]['step'], 0)
        self.assertEqual(series['series']['loss']['invalid_steps'], [600])
        self.assertEqual(series['invalid_metrics'], {'loss': [600]})
        self.assertEqual(self.client.get(endpoint + '?attempt=2').status_code, 404)
        self.assertEqual(self.client.get(endpoint + '/series?start_step=4&end_step=2').status_code, 422)
        self.login('other')
        self.assertEqual(self.client.get(endpoint + '/series').status_code, 404)
