"""Cache boundary, replay ordering, permission checks and fallback with an empty cache."""
import os
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

import test_auth_api
from traincloud.api import app
from traincloud.artifacts import run_directory
from traincloud.hot_cache import cache, HotCache, MAX_BYTES
from traincloud.stream_api import read_batch


class CacheTests(unittest.TestCase):
    def test_timeouts_open_breaker_and_recover(self):
        instance = HotCache("cache-0:26379")
        client = Mock()
        client.get.side_effect = [TimeoutError(), b'{"ok":true}']
        with patch.dict("sys.modules", {"redis.exceptions": SimpleNamespace(RedisError=OSError)}), \
                patch("traincloud.hot_cache.connect", return_value=client), \
                patch("traincloud.hot_cache.time.monotonic", return_value=10) as now:
            self.assertIsNone(instance.get("k"))
            instance.put("k", "unused", 5)
            client.set.assert_not_called()
            now.return_value = 12
            self.assertEqual(instance.get("k"), {"ok": True})
            self.assertEqual(client.connection_pool.get_master_address.call_count, 2)
            self.assertEqual(instance.failures, 0)

    def test_corrupt_or_oversized_entry_is_a_miss(self):
        instance = HotCache("enabled")
        instance._command = Mock(return_value=b"broken")
        instance.put("k", "x"*MAX_BYTES, 1)
        instance.put("k", True, 0)
        instance._command.assert_not_called()
        self.assertIsNone(instance.get("k"))

    def test_event_page_separates_scope_attempt_and_cursor(self):
        task, owner = uuid4(), uuid4()
        key = cache.key("events", owner, task, 1, 0)
        with patch.object(cache, "get", side_effect={key: [{"id": 12}]}.get):
            db = Mock()
            db.connect.side_effect = RuntimeError("cache miss")
            self.assertEqual(read_batch(db, task, 1, 0, owner), ([{"id": 12}], False))
            for args in [(task, 1, 0, None), (task, 1, 0, uuid4()), (task, 2, 0, owner),
                         (task, 1, 12, owner), (uuid4(), 1, 0, owner)]:
                with self.assertRaisesRegex(RuntimeError, "cache miss"):
                    read_batch(db, *args)

    def test_shared_node_view_excludes_unneeded_metadata(self):
        from traincloud import infrastructure as infra
        view = {"metadata": {"labels": {"worker": "yes"}, "annotations": {"extra": "drop"}},
                "status": {"allocatable": {"cpu": "3"}}}
        with patch.object(infra, "_worker_expiry", 0), patch.object(infra, "_worker_nodes", None), \
                patch.object(infra.config, "load_incluster_config"), patch.object(infra.client, "ApiClient"), \
                patch.object(infra, "collect", return_value={"items": [view], "status": "ok"}), \
                patch.object(cache, "put") as put:
            result = infra.worker_nodes()
            self.assertNotIn("annotations", result[0]["metadata"])
            put.assert_called_once_with(cache.key("capacity"), result, 10)


@unittest.skipUnless(test_auth_api.TEST_DSN, "Requires PostgreSQL")
class CacheApiTests(unittest.TestCase):
    drop_schema = staticmethod(test_auth_api.AuthApiTests.drop_schema)
    bootstrap = test_auth_api.AuthApiTests.bootstrap
    login = test_auth_api.AuthApiTests.login
    create_user = test_auth_api.AuthApiTests.create_user

    def setUp(self):
        test_auth_api.AuthApiTests.setUp(self)
        self.values = {}

        def command(operation, key, *args, **kwargs):
            if operation == "get":
                return self.values.get(key)
            self.assertGreater(kwargs["px"], 0)
            self.values[key] = args[0]
        self.enterContext(patch.object(cache, "addresses", "sentinel"))
        self.enterContext(patch.object(cache, "_command", command))
        self.bootstrap()
        self.login("admin")

    def test_series_invalidates_on_append_and_checks_owner_before_hit(self):
        self.create_user("alice")
        self.create_user("bob")
        self.login("alice")
        ds = self.client.post("/api/datasets", content=b'{"text":"sample"}\n').json()["version_id"]
        task = self.client.post("/api/tasks", json={"stage": "prepare-data", "inputs": {"source": ds}}).json()["id"]
        path = run_directory(Path(os.environ["ARTIFACT_ROOT"]), task, 1) / "metrics.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('{"step":1,"loss":2}\n')
        url = f"/api/tasks/{task}/metrics/series"
        first = self.client.get(url).json()
        with patch("traincloud.metric_series.curve_bundle", side_effect=AssertionError("rescanned")):
            self.assertEqual(first, self.client.get(url).json())
        with path.open("a") as f:
            f.write('{"step":2,"loss":1}\n')
        self.assertEqual(self.client.get(url).json()["series"]["loss"]["count"], 2)
        self.assertEqual(self.client.get(url+"?end_step=1").json()["series"]["loss"]["count"], 1)
        self.login("bob")
        self.assertEqual(self.client.get(url).status_code, 404)

    def test_eviction_cannot_restore_a_session_or_reset_the_limit(self):
        from traincloud.accounts import LOGIN_WINDOW_LIMIT
        cookie = self.client.cookies.get("traincloud_admin_session")
        self.client.post("/api/auth/logout").raise_for_status()
        self.assertTrue(any(":revoked:" in k for k in self.values))
        self.values.clear()
        self.assertIsNone(app.state.accounts.session_account(cookie))
        payload = {"email": "admin@example.org", "password": test_auth_api.PASSWORD}
        for _ in range(LOGIN_WINDOW_LIMIT - 1):
            self.client.post("/api/auth/login", json=payload).raise_for_status()
        self.assertIn(cache.key("login-limit", payload["email"]), self.values)
        self.assertTrue(all(payload["email"] not in key for key in self.values))
        with patch.object(app.state.database, "connect", side_effect=AssertionError("reached DB")):
            self.assertEqual(self.client.post("/api/auth/login", json=payload).status_code, 429)
        self.values.clear()
        self.assertEqual(self.client.post("/api/auth/login", json=payload).status_code, 429)
