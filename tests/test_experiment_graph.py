"""Draft and DAG contract with real PostgreSQL and the Kubernetes boundary simulated."""
import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import UUID

from kubernetes.client.exceptions import ApiException
import test_asset_handoff
import test_auth_api
from traincloud import catalog
from traincloud.api import app
from traincloud.controller import Controller
from traincloud.jobs import JobSettings


@unittest.skipUnless(test_auth_api.TEST_DSN, "Requires PostgreSQL")
class ExperimentGraphTests(unittest.TestCase):
    drop_schema = staticmethod(test_auth_api.AuthApiTests.drop_schema)
    bootstrap = test_auth_api.AuthApiTests.bootstrap
    login = test_auth_api.AuthApiTests.login
    create_user = test_auth_api.AuthApiTests.create_user
    seed = test_asset_handoff.HandoffTests.seed

    def setUp(self):
        self.enterContext(patch.dict(os.environ, TRAIN_DEVICE="cpu"))
        test_asset_handoff.HandoffTests.setUp(self)
        self.db = app.state.database
        self.batch = Mock()
        self.batch.read_namespaced_job.side_effect = ApiException(status=404)
        self.batch.create_namespaced_job.return_value.metadata.uid = "uid"
        self.controller = Controller(self.db, self.batch, Mock(), JobSettings(
            "demo", "worker", "pvc", "", train_device="cpu", node_selector={"pool": "cpu"}),
            Path(os.environ["ARTIFACT_ROOT"]), ["sft", "evaluate"])
        self.data = self.seed("prepared_dataset")
        self.task = {"stage": "sft", "inputs": {"model": self.seed("model"), "dataset": self.data},
                     "resources": {"cpu_cores": 1, "memory_mib": 2048, "disk_mib": 1024}}
        self.path = "/api/experiments/" + self.client.post("/api/experiments", json={"name": "grid"}).json()["id"]

    def add(self, **fields):
        response = self.client.post(self.path + "/tasks", json={**self.task, **fields})
        self.assertEqual(response.status_code, 202, response.text)
        return response.json()["id"]

    def start(self, size=2):
        result = self.client.post(self.path + "/start", json={"max_parallelism": size})
        self.assertEqual(result.status_code, 202, result.text)

    def detail(self):
        return self.client.get(self.path).json()

    def reconcile(self, key):
        self.controller.reconcile(UUID(key))

    def finish(self, key, success):
        with self.db.connect() as conn:
            run = self.db._scoped_run(conn, key, None, lock=True)
            if success:
                catalog.register_result(conn, run, {"model": "test/" + key})
            Controller.update(conn, key, "succeeded" if success else "failed")

    def test_drafts_are_inert_and_start_is_explicit_and_atomic(self):
        self.assertEqual(self.client.post(self.path + "/start", json={}).status_code, 409)
        a = self.add()
        revision = self.detail()["revision"]
        b = self.add(inputs={"model": {"task_id": a}, "dataset": self.data})
        self.db.initialize()
        detail = self.detail()
        self.assertIsNone(detail["started_at"])
        self.assertEqual([row["status"] for row in detail["tasks"]], ["draft", "draft"])
        self.assertEqual(detail["tasks"][0]["virtual_output"],
                         {"format": "model", "task_id": a, "version_id": None, "objective": "causal_lm"})
        self.assertEqual(detail["tasks"][1]["input_tasks"], {"model": a})
        self.assertEqual(detail["tasks"][1]["layer"], 1)
        self.reconcile(a)
        self.controller.tick(lambda: False)
        self.batch.read_namespaced_job.assert_not_called()
        self.assertEqual(self.client.get("/api/billing").json()["total"], 0)
        self.assertEqual(self.client.post(f"/api/tasks/{a}/cancel").status_code, 409)
        self.assertEqual(self.client.post(self.path + "/start", json={"revision": revision}).status_code, 409)
        for limit in (0, -1, True, 1.5):
            self.assertEqual(self.client.post(self.path + "/start", json={"max_parallelism": limit}).status_code, 422)
        self.start()
        self.assertEqual(self.detail()["max_parallelism"], 2)
        self.assertEqual(self.client.post(self.path + "/start", json={}).status_code, 409)
        self.assertEqual(self.client.post(self.path + "/tasks", json=self.task).status_code, 409)
        self.assertEqual(self.client.delete(self.path + "/tasks/" + b).status_code, 409)
        self.assertEqual(self.client.put(self.path + "/tasks/" + b, json=self.task).status_code, 409)
        self.assertEqual([t["status"] for t in self.detail()["tasks"]], ["waiting"] * 2)

    def test_missing_bundle_never_publishes_or_unblocks_consumers(self):
        from types import SimpleNamespace as Obj
        from traincloud.artifacts import run_directory, write_json
        parent = self.add()
        child = self.add(stage="evaluate", inputs={"model": {"task_id": parent}, "dataset": self.data})
        self.start()
        self.reconcile(parent)
        directory = run_directory(self.controller.root, UUID(parent), 1)
        write_json(directory / "result.json", {"model": (directory / "model").relative_to(self.controller.root).as_posix()})
        self.batch.read_namespaced_job.side_effect = None
        self.batch.read_namespaced_job.return_value = Obj(
            metadata=Obj(uid="uid", labels={"traincloud.io/run":parent}),
            status=Obj(conditions=[Obj(type="Complete", status="True")]))
        self.controller.core.list_namespaced_pod.return_value.items = []
        self.reconcile(parent)
        self.assertEqual(self.detail()["tasks"][0]["status"], "running")
        for _ in range(2):
            with self.db.connect() as conn:
                conn.execute("UPDATE reconcile_retry SET next_at=now() WHERE run_id=%s", (parent,))
            self.reconcile(parent)
        self.reconcile(child)
        self.assertEqual([t["status"] for t in self.detail()["tasks"]], ["failed", "blocked"])
        self.assertFalse(self.client.get("/api/tasks/" + parent).json()["outputs"])
        self.assertEqual(self.client.get("/api/billing").json()["occupied"]["max_tasks"], 0)

    def test_invalid_grpo_rolls_back_batch_and_edit(self):
        item = {**self.task, "stage": "grpo"}
        self.assertEqual(self.client.post("/api/tasks", json=item).status_code, 422)
        extreme = self.client.post("/api/tasks", headers={"Content-Type": "application/json"},
                                   content='{"stage":"grpo","config":{"rewards":[{"type":"exact_match","weight":1e400}]}}')
        self.assertEqual(extreme.status_code, 422, extreme.text)
        for path in (self.path + "/batch", "/api/experiments"):
            body = {"tasks": [self.task, item]}
            if path == "/api/experiments":
                body["name"] = "invalid"
            response = self.client.post(path, json=body)
            self.assertEqual(response.status_code, 422, response.text)
            self.assertIn("rewards", response.text)
            self.assertIn(1, response.json()["detail"][0]["loc"])
        self.assertFalse(self.detail()["tasks"])
        config = {"rewards": [{"type": "unique_characters"}]}
        key = self.add(stage="grpo", config=config)
        self.assertEqual(self.client.put(self.path + "/tasks/" + key, json=item).status_code, 422)
        self.assertEqual(self.detail()["tasks"][0]["config"], config)

    def test_grpo_python_entry_is_authorized_and_checked_before_batch_insert(self):
        self.enterContext(patch.dict(os.environ, ALLOW_PYTHON_REWARDS="true"))
        self.login("admin")
        plugin = self.client.post("/api/rewards", json={
            "source": "raise RuntimeError('must not execute at admission')\ndef score(**kwargs): return []"})
        self.assertEqual(plugin.status_code, 201, plugin.text)
        spec = {"type": "python", "plugin_id": plugin.json()["plugin_id"]}
        item = {**self.task, "stage": "grpo", "config": {"rewards": [spec]}}
        result = self.client.post("/api/experiments", json={"name": "check", "tasks": [self.task, item]})
        self.assertEqual(result.status_code, 422, result.text)
        self.assertIn("tasks[1]", result.text)
        self.assertIn("rewards[0]", result.text)
        spec["function"] = "score"
        created = self.client.post("/api/tasks", json=item)
        self.assertEqual(created.status_code, 202, created.text)
        self.login("owner")
        self.assertEqual(self.client.post("/api/tasks", json=item).status_code, 403)

    def test_fan_out_join_and_capacity_reservations(self):
        a = self.add(config={"learning_rate": .0001})
        b = self.add(config={"learning_rate": .0002}, resources={**self.task["resources"], "cpu_cores": 2})
        join = self.add(stage="evaluate", inputs={"model": {"task_id": a}, "baseline": {"task_id": b}, "dataset": self.data})
        c = self.add()
        self.start()
        self.reconcile(join)
        self.assertTrue(self.controller._reconcile(UUID(a)))  # reserved before job creation
        self.reconcile(b)
        self.reconcile(c)
        self.reconcile(a)
        self.assertEqual(self.batch.create_namespaced_job.call_count, 2)
        self.assertEqual(self.client.get("/api/billing").json()["occupied"]["cpu_cores"], 3)
        self.finish(a, True)
        self.reconcile(join)
        self.reconcile(c)
        self.assertEqual([t["status"] for t in self.detail()["tasks"]], ["succeeded", "submitted", "waiting", "submitted"])
        self.finish(b, True)
        self.reconcile(join)
        self.reconcile(join)
        snapshot = self.detail()["tasks"]
        self.assertEqual(snapshot[2]["status"], "submitted")
        locked = self.client.get("/api/tasks/" + join).json()["inputs"]
        for i, slot in enumerate(["model", "baseline"]):
            self.assertEqual(locked[slot]["id"], snapshot[i]["virtual_output"]["version_id"])
        self.assertEqual(self.batch.create_namespaced_job.call_count, 4)

    def test_retry_unblocks_only_consumers_even_when_other_branch_advanced(self):
        a, b = self.add(), self.add()
        def child(parent):
            return self.add(inputs={"model": {"task_id": parent}, "dataset": self.data})
        c, d = child(a), child(b)
        e = child(c)
        self.start()
        for key in (a, b):
            self.reconcile(key)
            self.finish(key, False)
        for key in (c, d, e):
            self.reconcile(key)
        self.assertEqual([t["status"] for t in self.detail()["tasks"]][2:], ["blocked"] * 3)
        retry = self.client.post(f"/api/tasks/{a}/retry?resume=false")
        self.assertEqual(retry.status_code, 202, retry.text)
        self.assertEqual([t["status"] for t in self.detail()["tasks"]], ["waiting", "failed", "waiting", "blocked", "waiting"])
        self.reconcile(a)
        self.finish(a, True)
        self.reconcile(c)
        self.reconcile(c)
        self.assertEqual(self.detail()["tasks"][2]["status"], "submitted")

    def test_batch_atomicity_edit_remove_cycle_and_tenant_boundaries(self):
        result = self.client.post(self.path + "/batch", json={"tasks": [self.task, {**self.task, "inputs": {}}]})
        self.assertEqual(result.status_code, 422)
        self.assertEqual(self.detail()["tasks"], [])
        result = self.client.post(self.path + "/batch", json={"tasks": [self.task, self.task]})
        self.assertEqual(result.status_code, 202, result.text)
        a, b = [row["id"] for row in result.json()["tasks"]]
        def edit(key, parent):
            return self.client.put(self.path + "/tasks/" + key, json={**self.task, "config": {"learning_rate": .002},
                "inputs": {"model": {"task_id": parent}, "dataset": self.data}})
        self.assertEqual(edit(a, b).status_code, 200)
        self.assertEqual(edit(b, a).status_code, 422)
        self.assertEqual(edit(b, b).status_code, 422)
        self.assertEqual(self.client.delete(self.path + "/tasks/" + b).status_code, 409)
        self.assertEqual(self.detail()["tasks"][0]["config"]["learning_rate"], .002)
        self.assertEqual(self.detail()["tasks"][1]["input_tasks"], {})
        other = self.client.post("/api/experiments", json={"name":"other", "tasks":[self.task]}).json()
        self.assertEqual(edit(a, other["tasks"][0]["id"]).status_code, 404)
        self.login("outsider")
        self.assertEqual(self.client.post(self.path + "/start", json={}).status_code, 404)
        self.assertEqual(edit(a, b).status_code, 404)
        self.assertEqual(self.client.delete(self.path + "/tasks/" + a).status_code, 404)
        self.login("owner")
        self.assertEqual(self.client.delete(self.path + "/tasks/" + a).status_code, 204)
        self.assertEqual(self.detail()["tasks"][0]["id"], b)

    def test_concurrent_controllers_and_restarts_enforce_serial_mode(self):
        ids = [self.add() for _ in range(4)]
        self.start(1)
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(self.reconcile, ids))
        self.db.initialize()
        for row in self.detail()["tasks"]:
            if row["status"] == "waiting":
                self.reconcile(row["id"])
        self.assertEqual(self.batch.create_namespaced_job.call_count, 1)
        self.assertEqual(self.client.get("/api/billing").json()["total"], 1)

    def test_ready_branch_is_not_hidden_by_first_fifty_unready_tasks(self):
        a = self.add()
        dependent = {**self.task, "inputs": {"model": {"task_id": a}, "dataset": self.data}}
        for _ in range(2):
            response = self.client.post(self.path + "/batch", json={"tasks": [dependent] * 32})
            self.assertEqual(response.status_code, 202, response.text)
        b = self.add()
        self.start()
        self.controller.tick(lambda: False)
        rows = self.detail()["tasks"]
        self.assertEqual([r["id"] for r in rows if r["status"] == "submitted"], [a, b])
        self.assertEqual(self.batch.create_namespaced_job.call_count, 2)

    def test_batch_can_mix_existing_virtual_outputs_with_internal_template_edges(self):
        base = self.add()
        tasks = [self.task, {"stage": "evaluate", "inputs": {"model": {"task_index": 0},
                 "baseline": {"task_id": base}, "dataset": self.data}}]
        response = self.client.post(self.path + "/batch", json={"tasks": tasks})
        self.assertEqual(response.status_code, 202, response.text)
        rows = self.detail()["tasks"]
        self.assertEqual(rows[2]["input_tasks"], {"model": rows[1]["id"], "baseline": base})
        tasks[1]["inputs"]["model"] = {"task_index": 1}
        self.assertEqual(self.client.post(self.path + "/batch", json={"tasks": tasks}).status_code, 422)
        self.assertEqual(len(self.detail()["tasks"]), 3)

    def test_edit_rechecks_descendant_objectives_and_rolls_back_entire_edit(self):
        arch = self.add(stage="prepare-model", inputs={"dataset": self.data})
        base = self.add(stage="pretrain", inputs={"model": {"task_id": arch}, "dataset": self.data})
        self.add(inputs={"model": {"task_id": base}, "dataset": self.data})
        before = self.detail()
        result = self.client.put(f"{self.path}/tasks/{arch}", json={
            "stage":"prepare-model", "config":{"architecture":"bert_mlm"}, "inputs":{"dataset":self.data}})
        self.assertEqual(result.status_code, 422, result.text)
        self.assertIn("masked_lm", result.text)
        self.assertEqual(before, self.detail())

    def test_fresh_schema_enforces_ownership_and_resources(self):
        import psycopg

        key = self.add()
        for table, column, identifier in (("run", "owner_id", key), ("run", "resources", key),
                                          ("pipeline", "owner_id", self.detail()["id"]),
                                          ("asset", "owner_id", self.data)):
            with self.subTest(table=table, column=column):
                with self.assertRaises(psycopg.errors.NotNullViolation), self.db.connect() as conn:
                    conn.execute(f"UPDATE {table} SET {column}=NULL WHERE id=%s", (identifier,))

    def test_prepare_model_rejects_non_schema_options(self):
        for field in ("gpt2", "unknown_option"):
            response = self.client.post(self.path + "/tasks", json={"stage": "prepare-model",
                "inputs": {"dataset": self.data}, "config": {field: {"n_layer": 3}}})
            self.assertEqual(response.status_code, 422, response.text)
        self.assertEqual(self.detail()["tasks"], [])

    def test_retried_join_remains_blocked_until_both_branches_can_run(self):
        a, b = self.add(), self.add()
        join = self.add(stage="evaluate", inputs={"dataset":self.data, "model":{"task_id":a}, "baseline":{"task_id":b}})
        self.start()
        for key in (a, b):
            self.reconcile(key)
            self.finish(key, False)
        self.reconcile(join)
        for key, expected in ((a, "blocked"), (b, "waiting")):
            self.assertEqual(self.client.post(f"/api/tasks/{key}/retry?resume=false").status_code, 202)
            self.assertEqual(self.detail()["tasks"][-1]["status"], expected)
