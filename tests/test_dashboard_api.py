import unittest
from uuid import uuid4
from unittest.mock import patch
import test_auth_api
from traincloud.api import app

@test_auth_api.unittest.skipUnless(test_auth_api.TEST_DSN, 'Requires PostgreSQL')
class DashboardApiTests(unittest.TestCase):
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

    def test_overview_counts_all_records_and_scopes_owner(self):
        raw = self.client.post('/api/datasets', content=b'{"text":"hello"}\n').json()['version_id']
        for i in range(103):
            response = self.client.post('/api/tasks', json={'stage':'prepare-data', 'inputs':{'source':raw}})
            self.assertEqual(response.status_code, 202)
        response = self.client.get('/api/overview')
        self.assertEqual(response.status_code, 200, response.text)
        data = response.json()
        self.assertEqual(data['tasks']['total'], 103)
        self.assertEqual(data['tasks']['waiting'], 103)
        self.assertEqual(data['assets']['dataset'], 1)
        self.assertEqual(len(data['activity']), 7)
        self.assertEqual(sum(d['submitted'] for d in data['activity']), 103)
        self.assertEqual(len(data['recent_tasks']), 8)
        self.login('other')
        self.assertEqual(self.client.get('/api/overview').json()['tasks']['total'], 0)
        self.assertEqual(self.client.get('/api/admin/cluster').status_code, 403)
        self.login('admin')
        self.assertEqual(self.client.get('/api/overview').json()['tasks']['total'], 103)

    def test_cluster_endpoint_requires_admin_and_returns_partial_status(self):
        self.assertEqual(self.client.get('/api/admin/cluster').status_code, 403)
        self.login('admin')
        with patch('traincloud.infrastructure.cluster_snapshot', return_value={'status':'partial','nodes':[]}):
            response = self.client.get('/api/admin/cluster')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['status'], 'partial')

    @patch("traincloud.operations.cluster_snapshot", return_value={"pods": []})
    def test_component_permissions_idempotency_and_audit(self, snapshot):
        base = "/api/admin/components"
        cmd = dict(request_id=str(uuid4()), component="postgres", action="analyze",
                   expected="database", confirmation="PostgreSQL", reason="更新统计")
        send = lambda **kw: self.client.post(base + "/actions", json={**cmd, **kw})
        self.assertEqual(self.client.get(base).status_code, 403)
        self.assertEqual(send().status_code, 403)
        snapshot.assert_not_called()
        self.login("admin")
        self.assertEqual(send(action="failover").status_code, 422)
        self.assertEqual(send(script="noop").status_code, 422)
        self.assertEqual(send(confirmation="redis").status_code, 422)
        self.assertEqual(send().json()["state"], "succeeded")
        self.assertEqual(send().json()["state"], "succeeded")
        self.assertEqual(send(reason="不同内容").status_code, 409)
        body = self.client.get(base).json()
        self.assertEqual(len(body["history"]), 1)
        self.assertEqual(body["history"][0]["actor_name"], "admin")
        self.assertEqual(body["items"][0]["actions"], [])

    @patch("traincloud.operations.cluster_snapshot")
    def test_component_controls_require_fresh_healthy_samples_and_idle_worker(self, snapshot):
        snapshot.return_value = {"pods": [dict(name=f"cache-{n}", namespace="traincloud-redis",
              ready=2, containers=2, phase="Running") for n in range(3)]}
        base = "/api/admin/components"
        self.login("admin")
        def send(expected="cache-0", action="failover"):
            return self.client.post(base + "/actions", json=dict(request_id=str(uuid4()),
                component="redis", action=action, expected=expected, confirmation="Redis", reason="演练"))
        with app.state.database.connect() as conn:
            conn.execute("""INSERT INTO ops_reading(component,value)
                VALUES ('redis','{"primary":"cache-0","healthy":true}')""")
        self.assertEqual(send("cache-1").status_code, 409)
        self.assertEqual(send().json()["state"], "queued")
        self.assertEqual(send(action="inspect").status_code, 409)
        with app.state.database.connect() as conn:
            conn.execute("UPDATE ops_request SET created_at=now()-interval '60 seconds'")
            conn.execute("UPDATE ops_reading SET sampled_at=now()-interval '60 seconds'")
        data = self.client.get(base).json()
        self.assertEqual(data["history"][0]["state"], "failed")
        self.assertEqual(data["items"][0]["status"], "stale")
        self.assertEqual(send().status_code, 409)
