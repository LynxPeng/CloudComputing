import os
import unittest
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo

from traincloud.api import app


TEST_DSN = os.getenv("TRAINCLOUD_TEST_DATABASE_URL")
HEADERS = {"X-TrainCloud-Request": "1"}
PASSWORD = "a test account password only"


@unittest.skipUnless(TEST_DSN, "Requires a PostgreSQL test database")
class AuthApiTests(unittest.TestCase):
    def setUp(self):
        from fastapi.testclient import TestClient

        artifacts = self.enterContext(TemporaryDirectory())
        schema = "auth_test_" + uuid4().hex
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        self.addCleanup(self.drop_schema, schema)
        dsn = make_conninfo(TEST_DSN, options=f"-c search_path={schema}")
        self.legacy_pipeline = uuid4()
        with psycopg.connect(dsn) as connection:
            connection.execute("CREATE TABLE pipeline (id UUID PRIMARY KEY, name TEXT NOT NULL, "
                               "created_at TIMESTAMPTZ NOT NULL DEFAULT now())")
            connection.execute("INSERT INTO pipeline (id, name) VALUES (%s, 'legacy')", (self.legacy_pipeline,))
        self.enterContext(patch.dict(os.environ, {"DATABASE_URL": dsn, "ARTIFACT_ROOT": artifacts,
                                                  "AUTH_COOKIE_SECURE": "false", "ALLOW_PYTHON_REWARDS": "true"}))
        self.client = self.enterContext(TestClient(app, headers=HEADERS))

    @staticmethod
    def drop_schema(schema):
        with psycopg.connect(TEST_DSN) as connection:
            connection.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))

    def bootstrap(self):
        from traincloud.accounts import AccountStore

        return AccountStore(app.state.database).create("admin", PASSWORD, "admin")

    def login(self, username):
        response = self.client.post("/api/auth/login", json={"username": username, "password": PASSWORD})
        self.assertEqual(response.status_code, 200, response.text)
        return response

    def create_user(self, username):
        response = self.client.post("/api/admin/users", json={"username": username, "password": PASSWORD})
        self.assertEqual(response.status_code, 201, response.text)
        self.assertEqual(response.json()["role"], "user")
        return response.json()

    def test_login_session_revocation_and_admin_boundary(self):
        self.assertEqual(self.client.get("/api/pipelines").status_code, 401)
        self.assertEqual(self.client.get("/api/admin/users").status_code, 401)
        self.bootstrap()
        login = self.login("Admin")
        self.assertIn("HttpOnly", login.headers["Set-Cookie"])
        self.assertIn("SameSite=strict", login.headers["Set-Cookie"])
        self.assertEqual(self.client.get("/api/auth/me").json()["role"], "admin")
        user = self.create_user("researcher")
        self.assertEqual(self.client.get("/api/admin/users").status_code, 200)
        rejected = self.client.post("/api/admin/users", json={"username": "invalid", "password": [PASSWORD]})
        self.assertEqual(rejected.status_code, 422)
        self.assertNotIn(PASSWORD, rejected.text)
        failed = self.client.post("/api/auth/login", json={"username": "admin", "password": "wrong"})
        self.assertEqual(failed.status_code, 401)
        self.login("researcher")
        self.assertEqual(self.client.get("/api/auth/me").json()["id"], user["id"])
        self.assertEqual(self.client.get("/api/admin/users").status_code, 403)
        self.assertEqual(self.client.post("/api/rewards", json={"source": "def reward(): pass"}).status_code, 403)
        token = next(iter(self.client.cookies.jar)).value
        self.assertEqual(self.client.post("/api/auth/logout").status_code, 204)
        self.assertEqual(self.client.get("/api/auth/me", headers={"Cookie": f"traincloud_session={token}"}).status_code, 401)
        headers = self.client.headers
        header_value = headers.pop("X-TrainCloud-Request")
        try:
            self.assertEqual(self.client.post("/api/auth/login", json={"username": "admin", "password": PASSWORD}).status_code, 403)
        finally:
            headers["X-TrainCloud-Request"] = header_value

    def test_secure_cookie_expiry_and_login_limit(self):
        from traincloud.accounts import LOGIN_WINDOW_LIMIT

        self.bootstrap()
        with patch.dict(os.environ, {"AUTH_COOKIE_SECURE": "true"}):
            login = self.login("admin")
        self.assertIn("Secure", login.headers["Set-Cookie"])
        token = next(iter(self.client.cookies.jar)).value
        request = {"Cookie": f"traincloud_session={token}"}
        self.assertEqual(self.client.get("/api/auth/me", headers=request).status_code, 200)
        with app.state.database.connect() as connection:
            connection.execute("UPDATE auth_session SET expires_at = now() - interval '1 second'")
        self.assertEqual(self.client.get("/api/auth/me", headers=request).status_code, 401)
        for _ in range(LOGIN_WINDOW_LIMIT - 1):
            self.assertEqual(self.client.post("/api/auth/login", json={"username": "admin", "password": "wrong"}).status_code, 401)
        limited = self.client.post("/api/auth/login", json={"username": "admin", "password": PASSWORD})
        self.assertEqual(limited.status_code, 429)
        self.assertGreater(int(limited.headers["Retry-After"]), 0)

    def test_runs_and_reused_inputs_are_scoped_to_owner(self):
        self.bootstrap()
        self.login("admin")
        self.create_user("researcher-one")
        self.create_user("researcher-two")
        self.login("researcher-one")
        uploaded = self.client.post("/api/datasets", content=b'{"text":"sample"}\n')
        self.assertEqual(uploaded.status_code, 201)
        asset = uploaded.json()["asset_id"]
        payload = {"name": "experiment", "stages": [{"stage": "prepare-data", "config": {"asset_id": asset}}]}
        submitted = self.client.post("/api/pipelines", json=payload)
        self.assertEqual(submitted.status_code, 202, submitted.text)
        pipeline_id = submitted.json()["id"]
        run_id = self.client.get(f"/api/pipelines/{pipeline_id}").json()["runs"][0]["id"]
        self.login("researcher-two")
        self.assertEqual(self.client.get("/api/pipelines").json(), [])
        self.assertEqual(self.client.get(f"/api/pipelines/{pipeline_id}").status_code, 404)
        self.assertEqual(self.client.get(f"/api/pipelines/{self.legacy_pipeline}").status_code, 404)
        for action in ("metrics", "observations", "export"):
            self.assertEqual(self.client.get(f"/api/runs/{run_id}/{action}").status_code, 404)
        for action in ("cancel", "retry"):
            self.assertEqual(self.client.post(f"/api/runs/{run_id}/{action}").status_code, 404)
        self.assertEqual(self.client.post("/api/pipelines", json=payload).status_code, 404)
        payload["stages"] = [{"stage": "prepare-model", "config": {"dataset_run_id": run_id}}]
        self.assertEqual(self.client.post("/api/pipelines", json=payload).status_code, 404)
        payload["stages"] = [{"stage": "grpo", "config": {"rewards": [{"type": "python"}]}}]
        self.assertEqual(self.client.post("/api/pipelines", json=payload).status_code, 403)
        self.login("admin")
        self.assertEqual(self.client.get(f"/api/pipelines/{self.legacy_pipeline}").status_code, 200)

    def test_asset_version_is_reusable_in_queues_and_standalone_tasks(self):
        self.bootstrap()
        self.login("admin")
        self.create_user("researcher")
        self.create_user("other-user")
        self.login("researcher")
        uploaded = self.client.post("/api/datasets", content=b'{"text":"sample"}\n')
        self.assertEqual(uploaded.status_code, 201, uploaded.text)
        version_id = uploaded.json().get("asset_version_id")
        self.assertIsNotNone(version_id)
        assets = self.client.get("/api/assets?kind=dataset")
        self.assertEqual(assets.status_code, 200, assets.text)
        self.assertEqual(assets.json()[0]["latest_version_id"], version_id)
        task = {"stage": "prepare-data", "inputs": {"source": version_id}, "config": {}}
        experiment_ids = []
        task_ids = []
        for name in ("Queue A", "Queue B"):
            experiment = self.client.post("/api/experiments", json={"name": name})
            self.assertEqual(experiment.status_code, 201, experiment.text)
            experiment_id = experiment.json()["id"]
            experiment_ids.append(experiment_id)
            queued = self.client.post(f"/api/experiments/{experiment_id}/tasks", json=task)
            self.assertEqual(queued.status_code, 202, queued.text)
            task_ids.append(queued.json()["id"])
        extra = self.client.post(f"/api/experiments/{experiment_ids[0]}/tasks", json=task)
        self.assertEqual(extra.status_code, 202, extra.text)
        experiment = self.client.get(f"/api/experiments/{experiment_ids[0]}").json()
        self.assertEqual([row["id"] for row in experiment["tasks"]], [task_ids[0], extra.json()["id"]])
        standalone = self.client.post("/api/tasks", json=task)
        self.assertEqual(standalone.status_code, 202, standalone.text)
        detail = self.client.get(f"/api/tasks/{standalone.json()['id']}").json()
        self.assertIsNone(detail["experiment_id"])
        self.assertEqual(detail["inputs"]["source"]["id"], version_id)
        collection = uploaded.json()["collection_id"]
        replacement = self.client.post(f"/api/datasets?collection_id={collection}", content=b'{"text":"revision"}\n')
        self.assertEqual(replacement.status_code, 201, replacement.text)
        versions = self.client.get(f"/api/assets/{collection}").json()["versions"]
        self.assertEqual([row["version"] for row in versions], [2, 1])
        self.assertEqual(self.client.get(f"/api/tasks/{standalone.json()['id']}").json()["inputs"]["source"]["id"], version_id)
        self.login("other-user")
        self.assertEqual(self.client.get(f"/api/asset-versions/{version_id}").status_code, 404)
        self.assertEqual(self.client.post("/api/tasks", json=task).status_code, 404)
        self.assertEqual(self.client.post(f"/api/experiments/{experiment_ids[0]}/tasks", json=task).status_code, 404)
        self.assertEqual(self.client.post(f"/api/datasets?collection_id={collection}", content=b"{}\n").status_code, 404)


if __name__ == "__main__":
    unittest.main()
