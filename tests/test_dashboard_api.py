import unittest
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
        raw = self.client.post('/api/datasets', content=b'{"text":"hello"}\n').json()['asset_version_id']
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
