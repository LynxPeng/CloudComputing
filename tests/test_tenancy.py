"""PostgreSQL integration with the controller's Kubernetes boundary simulated."""

import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace as Obj
from unittest.mock import Mock, patch
from uuid import UUID

from kubernetes.client.exceptions import ApiException

import test_auth_api
from traincloud.api import app
from traincloud.controller import Controller
from traincloud.jobs import JobSettings


@unittest.skipUnless(test_auth_api.TEST_DSN, "Requires PostgreSQL")
class TenantTests(unittest.TestCase):
    drop_schema = staticmethod(test_auth_api.AuthApiTests.drop_schema)
    bootstrap = test_auth_api.AuthApiTests.bootstrap
    login = test_auth_api.AuthApiTests.login
    create_user = test_auth_api.AuthApiTests.create_user

    def setUp(self):
        test_auth_api.AuthApiTests.setUp(self)
        self.enterContext(patch.dict(os.environ, TRAIN_DEVICE="cpu"))
        self.admin = self.bootstrap()
        self.login("admin")
        self.owner = self.create_user("owner")["id"]
        self.other = self.create_user("other")["id"]
        self.path = "/api/admin/tenants/" + self.owner
        self.configure(max_tasks=1)
        self.login("owner")
        self.batch, self.core = Mock(), Mock()
        self.batch.read_namespaced_job.side_effect = ApiException(status=404)
        self.batch.create_namespaced_job.return_value.metadata.uid = "worker-uid"
        settings = JobSettings("demo", "worker", "shared", "", train_device="cpu", node_selector={"pool": "cpu"})
        self.controller = Controller(app.state.database, self.batch, self.core, settings,
                                     Path(os.environ["ARTIFACT_ROOT"]), [])

    def configure(self, enabled=True, **policy):
        response = self.client.put(self.path, json={"enabled": enabled, "policy": policy})
        self.assertEqual(response.status_code, 204, response.text)

    def submit(self):
        upload = self.client.post("/api/datasets", content=b'{"text":"test"}\n').json()
        response = self.client.post("/api/tasks", json={"stage": "prepare-data",
                                                        "inputs": {"source": upload["version_id"]}})
        self.assertEqual(response.status_code, 202, response.text)
        return UUID(response.json()["id"])

    def bill(self, **params):
        response = self.client.get("/api/billing", params=params)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def observe_job(self, task, state):
        self.batch.read_namespaced_job.side_effect = None
        self.batch.read_namespaced_job.return_value = Obj(
            metadata=Obj(uid="worker-uid", labels={"traincloud.io/run": str(task)}, deletion_timestamp=None),
            status=Obj(conditions=[]))
        container = Obj(name="worker", state=state)
        self.core.list_namespaced_pod.return_value.items = [
            Obj(metadata=Obj(owner_references=[Obj(uid="worker-uid", controller=True)]),
                status=Obj(container_statuses=[container], phase="Running", conditions=[]))]

    def test_tenant_auth_disable_revoke_and_reenable(self):
        self.assertEqual(self.bill()["id"], self.owner)
        self.assertEqual(self.client.get("/api/billing?tenant_id=" + self.other).status_code, 403)
        self.assertEqual(self.client.put(self.path, json={"enabled": True, "policy": {}}).status_code, 403)
        task = self.submit()
        old_token = self.client.cookies.get("traincloud_user_session")
        # Use the independent admin portal so the ordinary session remains in place.
        headers = {"X-TrainCloud-Portal": "admin"}
        self.client.post("/api/auth/login", headers=headers, json={
            "email": "admin@example.org", "password": test_auth_api.PASSWORD}).raise_for_status()
        disabled = {"enabled": False, "policy": {}}
        self.assertEqual(self.client.put("/api/admin/tenants/" + str(self.admin.id),
                                         headers=headers, json=disabled).status_code, 403)
        self.assertEqual(self.client.put(self.path, headers=headers, json=disabled).status_code, 204)
        self.assertEqual(self.client.get("/api/billing").status_code, 401)
        self.assertEqual(self.client.post("/api/auth/login", json={
            "email": "owner@example.org", "password": test_auth_api.PASSWORD}).status_code, 401)
        self.controller.reconcile(task)
        self.batch.create_namespaced_job.assert_not_called()
        self.client.put(self.path, headers=headers, json={"enabled": True, "policy": {}}).raise_for_status()
        self.assertIsNone(app.state.accounts.session_account(old_token))
        self.login("owner")
        self.controller.reconcile(task)
        self.assertEqual(self.bill()["occupied"]["max_tasks"], 1)

    def test_parallel_admission_isolation_and_release(self):
        tasks = [self.submit(), self.submit()]
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(self.controller.reconcile, tasks))
        self.batch.create_namespaced_job.assert_called_once()
        spec = self.batch.create_namespaced_job.call_args.args[1]
        self.assertEqual(spec["metadata"]["labels"]["traincloud.io/tenant"], self.owner)
        mounts = spec["spec"]["template"]["spec"]["containers"][0]["volumeMounts"]
        self.assertTrue(all(m.get("subPath") and m["mountPath"] != "/artifacts" for m in mounts))
        self.assertTrue(mounts[1]["readOnly"])
        first = UUID(self.bill()["items"][0]["run_id"])
        second = next(t for t in tasks if t != first)
        self.assertIn("租户配额", self.client.get(f"/api/tasks/{second}").json()["message"])
        self.login("other")
        self.controller.reconcile(self.submit())
        self.assertEqual(self.bill()["total"], 1)
        self.assertEqual(self.client.post(f"/api/tasks/{first}/cancel").status_code, 404)
        self.login("owner")
        self.client.post(f"/api/tasks/{first}/cancel").raise_for_status()
        self.controller.reconcile(first)
        self.controller.reconcile(second)
        bill = self.bill()
        self.assertEqual(bill["occupied"]["max_tasks"], 1)
        self.assertEqual(bill["items"][0]["run_id"], str(second))
        self.assertIsNone(bill["items"][1]["credits"])

    @patch.dict(os.environ, STREAM_ENABLED="true")
    def test_stream_offsets_replay_gap_and_isolation(self):
        from traincloud.streaming import capture
        from traincloud.artifacts import run_directory
        db = app.state.database
        with db.connect() as conn:
            conn.execute(Path("deploy/stream/enable.sql").read_text(encoding="utf8").split("GRANT")[0])
        task = self.submit()
        url = f"/api/tasks/{task}/stream?once=true"
        self.controller.reconcile(task)
        root = self.controller.root
        path = run_directory(root, task, 1)
        path.mkdir(parents=True, exist_ok=True)
        metrics = path / "metrics.jsonl"
        metrics.write_bytes(b'{"step":1,"loss":0.4}\n{"step":1,')
        (path / "worker.log").write_bytes("日志".encode()[:4])
        capture(db, root)
        with metrics.open("ab") as f:
            f.write(b'"eval_loss":0.5}\nbad\n')
        with (path / "worker.log").open("ab") as f:
            f.write("日志".encode()[4:])
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(lambda _: capture(db, root), range(2)))
        with db.connect() as conn:
            rows = conn.execute("SELECT * FROM stream_outbox ORDER BY id").fetchall()
            self.assertEqual([r["payload"]["step"] for r in rows if r["kind"] == "metric"], [1, 1])
            self.assertEqual("".join(r["payload"]["text"] for r in rows if r["kind"] == "log"), "日志")
            self.assertTrue(any(r["kind"] == "diagnostic" for r in rows))
            self.assertTrue(all(r["payload"]["seconds"] == 0 for r in rows if r["kind"] == "usage"))
            conn.execute("INSERT INTO stream_result SELECT id,'{}' FROM stream_outbox WHERE id<>%s",
                         (rows[1]["id"],))
        resp = self.client.get(url)
        self.assertIn("text/event-stream", resp.headers["content-type"])
        self.assertEqual(resp.text.count("event: "), 1)
        with db.connect() as conn:
            conn.execute("INSERT INTO stream_result VALUES (%s,'{}')", (rows[1]["id"],))
        replay = self.client.get(url + "&after=99999", headers={"Last-Event-ID": str(rows[0]["id"])})
        self.assertEqual(replay.text.count("event: "), len(rows) - 1)
        self.assertIn('"eval_loss":0.5', replay.text)
        self.assertEqual(self.client.get(url + "&attempt=2").status_code, 404)
        self.assertEqual(self.client.get(url + "&after=-1").status_code, 422)
        self.login("other")
        self.assertEqual(self.client.get(url).status_code, 404)
        self.client.cookies.clear()
        self.assertEqual(self.client.get(url).status_code, 401)

    def test_terminal_pods_wait_for_job_confirmation_without_returning_to_the_resource_queue(self):
        task = self.submit()
        self.controller.reconcile(task)
        start = datetime(2026, 1, 1, tzinfo=timezone.utc)
        self.observe_job(task, Obj(terminated=None, running=Obj(started_at=start)))
        self.controller.reconcile(task)
        self.assertEqual(self.client.get(f"/api/tasks/{task}").json()["status"], "running")
        self.observe_job(task, Obj(terminated=Obj(started_at=start, finished_at=start + timedelta(seconds=8))))
        pod = self.core.list_namespaced_pod.return_value.items[0]
        for phase in ["Succeeded", "Failed"]:
            with self.subTest(phase=phase):
                pod.status.phase = phase
                self.controller.reconcile(task)
                detail = self.client.get(f"/api/tasks/{task}").json()
                self.assertEqual(detail["status"], "running")
                self.assertIn("等待 Kubernetes 确认", detail["message"])
                self.assertFalse(detail["outputs"])
                self.assertIsNone(detail["result"])
                self.assertEqual(self.bill()["occupied"]["max_tasks"], 1)
        pod.status.phase = "Pending"
        self.controller.reconcile(task)
        self.assertEqual(self.client.get(f"/api/tasks/{task}").json()["status"], "pending")

    def test_rate_snapshot_terminal_observation_retry_and_no_double_charge(self):
        task = self.submit()
        self.controller.reconcile(task)
        self.login("admin")
        self.configure(rates={"cpu": 900})
        start = datetime(2026, 1, 1, tzinfo=timezone.utc)
        self.observe_job(task, Obj(terminated=Obj(started_at=start, finished_at=start + timedelta(minutes=30))))
        self.batch.read_namespaced_job.return_value.status.conditions = [Obj(type="Failed", status="True",
                                                                           reason="error", message="failed")]
        self.controller.reconcile(task)
        self.controller.reconcile(task)
        bill = self.bill(tenant_id=self.owner)
        self.assertEqual(Decimal(bill["credits"]), Decimal("56"))
        self.assertEqual(Decimal(bill["cpu_hours"]), Decimal("0.5"))
        self.assertEqual(bill["items"][0]["rates"]["cpu"], 100)
        self.assertEqual(bill["occupied"]["max_tasks"], 0)
        self.assertEqual(self.client.post(f"/api/tasks/{task}/retry?resume=false").status_code, 404)
        self.login("owner")
        self.client.post(f"/api/tasks/{task}/retry?resume=false").raise_for_status()
        self.batch.read_namespaced_job.side_effect = ApiException(status=404)
        self.controller.reconcile(task)
        self.assertEqual(self.bill(limit=1)["items"][0]["rates"]["cpu"], 900)
        self.assertEqual(self.bill(offset=1)["items"][0]["status"], "failed")
        self.assertEqual(Decimal(self.bill()["credits"]), 56)

    def test_two_workers_charge_actual_intervals_once(self):
        from traincloud import tenancy
        from traincloud.jobs import TaskResources

        task = self.submit()
        with app.state.database.connect() as conn:
            run = conn.execute("SELECT * FROM run WHERE id=%s FOR UPDATE", (task,)).fetchone()
            run["config"] = {"workers": 2}
            resources = TaskResources(cpu_cores=1, memory_mib=1024, disk_mib=2048)
            self.assertIsNone(tenancy.reserve(conn, run, resources))
            self.assertEqual(tenancy.occupied(conn, self.owner)["cpu_cores"], 2)
            start = datetime(2026, 1, 1, tzinfo=timezone.utc)
            for minutes in (10, 20, 10):
                state = Obj(terminated=Obj(started_at=start, finished_at=start + timedelta(minutes=minutes)))
                self.observe_job(task, state)
                pods = self.core.list_namespaced_pod.return_value.items
                pods[0].metadata.uid = str(minutes)
                tenancy.observe(conn, run, pods, "worker-uid")
            tenancy.settle(conn, task, "succeeded")
            tenancy.settle(conn, task, "succeeded")
        bill = self.bill()
        self.assertEqual(Decimal(bill["cpu_hours"]), Decimal("0.5"))
        self.assertEqual(Decimal(bill["credits"]), 56)
        self.assertEqual(Decimal(bill["items"][0]["seconds"]), 900)

    def test_cancel_while_running_and_repeated_delete(self):
        task = self.submit()
        self.controller.reconcile(task)
        start = datetime.now(timezone.utc) - timedelta(seconds=50)
        self.observe_job(task, Obj(terminated=None, running=Obj(started_at=start)))
        self.controller.reconcile(task)
        self.client.post(f"/api/tasks/{task}/cancel").raise_for_status()
        self.controller.reconcile(task)
        cutoff = self.bill()["items"][0]["ended_at"]
        self.controller.reconcile(task)
        self.batch.read_namespaced_job.side_effect = ApiException(status=404)
        self.controller.reconcile(task)
        row = self.bill()["items"][0]
        self.assertEqual(row["ended_at"], cutoff)
        self.assertGreater(Decimal(row["credits"]), 0)
        self.assertEqual(row["status"], "canceled")

    def test_invalid_policy_and_oversized_import(self):
        self.login("admin")
        for policy in ({"max_tasks": 0}, {"rates": {"cpu": -1}}, {"memory_mib": True}, {"role": "admin"}):
            self.assertEqual(self.client.put(self.path, json={"enabled": True, "policy": policy}).status_code, 422)
        self.configure(memory_mib=1024)
        self.login("owner")
        result = self.client.post("/api/imports/huggingface/model", json={"repo_id": "owner/model"})
        self.assertEqual(result.status_code, 422)
        self.assertIn("内存", result.json()["detail"])

    def test_uncertain_creation_keeps_one_reservation_and_missing_end_is_not_charged(self):
        task = self.submit()
        self.batch.create_namespaced_job.side_effect = ApiException(status=504)
        self.controller.reconcile(task)
        with self.controller.db.connect() as conn:
            conn.execute("UPDATE reconcile_retry SET next_at=now() WHERE run_id=%s", (task,))
        self.assertEqual(self.bill()["occupied"]["max_tasks"], 1)
        self.observe_job(task, Obj(terminated=None, running=Obj(started_at=datetime.now(timezone.utc))))
        self.controller.reconcile(task)
        self.batch.create_namespaced_job.assert_called_once()
        self.assertEqual(self.bill()["total"], 1)
        self.batch.read_namespaced_job.side_effect = ApiException(status=404)
        self.controller.reconcile(task)
        self.assertEqual(self.bill()["occupied"]["max_tasks"], 0)
        self.assertIsNone(self.bill()["items"][0]["credits"])

    def test_transient_output_read_failure_recovers_once_after_restart(self):
        from traincloud.worker import execute
        task = self.submit()
        self.controller.reconcile(task)
        result = execute(self.controller.root, task, 1, "prepare-data")
        self.assertIn("validation", result["warnings"][0])
        self.observe_job(task, Obj(terminated=None, running=None))
        self.core.list_namespaced_pod.return_value.items = []
        self.batch.read_namespaced_job.return_value.status.conditions = [Obj(type="Complete", status="True")]
        with patch("traincloud.controller.verify_output", side_effect=OSError("volume unavailable")):
            self.controller.reconcile(task)
        self.assertFalse(self.client.get(f"/api/tasks/{task}").json()["outputs"])
        restarted = Controller(app.state.database, self.batch, self.core, self.controller.settings,
                               self.controller.root, ["prepare-data"])
        self.assertEqual(self.bill()["occupied"]["max_tasks"], 1)
        with self.controller.db.connect() as conn:
            conn.execute("UPDATE reconcile_retry SET next_at=now() WHERE run_id=%s", (task,))
        restarted.tick(lambda: False)
        restarted.reconcile(task)
        detail = self.client.get(f"/api/tasks/{task}").json()
        self.assertEqual(detail["status"], "succeeded", detail)
        self.assertEqual(len(detail["outputs"]), 1)
        self.assertEqual(self.bill()["total"], 1)
        self.assertEqual(self.bill()["occupied"]["max_tasks"], 0)
        self.batch.create_namespaced_job.assert_called_once()

    def test_unwritable_volume_does_not_leave_a_permanent_reservation(self):
        task = self.submit()
        with patch("traincloud.controller.write_json", side_effect=OSError("read only")):
            for _ in range(3):
                with self.controller.db.connect() as conn:
                    conn.execute("UPDATE reconcile_retry SET next_at=now() WHERE run_id=%s", (task,))
                self.controller.reconcile(task)
        self.batch.create_namespaced_job.assert_not_called()
        self.assertEqual(self.bill()["occupied"]["max_tasks"], 0)
        self.assertEqual(self.bill()["items"][0]["status"], "failed")

    def test_repeated_denial_is_bounded_and_releases_reservation(self):
        task = self.submit()
        other = self.submit()
        self.batch.create_namespaced_job.side_effect = ApiException(status=403)
        self.controller.reconcile(task)
        self.controller.reconcile(task)
        self.assertEqual(self.batch.create_namespaced_job.call_count, 1)
        self.assertIn("403", self.client.get(f"/api/tasks/{task}").json()["message"])
        self.controller = Controller(app.state.database, self.batch, self.core, self.controller.settings,
                                     self.controller.root, ["prepare-data"])
        for _ in range(2):
            with self.controller.db.connect() as conn:
                conn.execute("UPDATE reconcile_retry SET next_at=now() WHERE run_id=%s", (task,))
            self.controller.reconcile(task)
        self.assertEqual(self.bill()["items"][0]["status"], "failed")
        self.assertEqual(self.bill()["occupied"]["max_tasks"], 0)
        self.batch.create_namespaced_job.side_effect = None
        self.controller.reconcile(other)
        self.assertEqual(self.client.get(f"/api/tasks/{other}").json()["status"], "submitted")

    def test_connection_loss_checks_existing_job_and_keeps_the_reservation(self):
        task = self.submit()
        self.batch.create_namespaced_job.side_effect = TimeoutError("no response")
        self.controller.reconcile(task)
        self.assertEqual(self.bill()["occupied"]["max_tasks"], 1)
        with self.controller.db.connect() as conn:
            conn.execute("UPDATE reconcile_retry SET next_at=now() WHERE run_id=%s", (task,))
        self.observe_job(task, Obj(terminated=None, running=Obj(started_at=datetime.now(timezone.utc))))
        self.controller.reconcile(task)
        self.assertEqual(self.client.get(f"/api/tasks/{task}").json()["status"], "running")
        self.batch.create_namespaced_job.assert_called_once()
        self.assertEqual(self.bill()["total"], 1)

    def test_throttling_recovers_or_can_be_canceled_during_backoff(self):
        task = self.submit()
        self.batch.create_namespaced_job.side_effect = ApiException(status=429)
        self.controller.reconcile(task)
        self.client.post(f"/api/tasks/{task}/cancel").raise_for_status()
        self.controller.tick(lambda: False)
        self.assertEqual(self.bill()["occupied"]["max_tasks"], 0)
        task = self.submit()
        self.controller.reconcile(task)
        with self.controller.db.connect() as conn:
            conn.execute("UPDATE reconcile_retry SET next_at=now() WHERE run_id=%s", (task,))
        self.batch.create_namespaced_job.side_effect = None
        self.controller.reconcile(task)
        self.assertEqual(self.client.get(f"/api/tasks/{task}").json()["status"], "submitted")
        self.assertEqual(self.bill()["total"], 2)

    def test_rejected_job_releases_quota_and_policy_audit_is_attributed(self):
        task = self.submit()
        self.batch.create_namespaced_job.side_effect = ApiException(status=422)
        self.controller.reconcile(task)
        self.assertEqual(self.bill()["occupied"]["max_tasks"], 0)
        self.assertEqual(self.bill()["items"][0]["status"], "failed")
        with app.state.database.connect() as conn:
            record = conn.execute("SELECT * FROM tenant_policy_change WHERE owner_id=%s", (self.owner,)).fetchone()
        self.assertEqual(record["actor_id"], self.admin.id)
        self.assertEqual(record["before_settings"]["policy"]["max_tasks"], 4)
        self.assertEqual(record["after_settings"]["policy"]["max_tasks"], 1)
