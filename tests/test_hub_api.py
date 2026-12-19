import unittest
import test_auth_api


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
