"""Exercise the public model tree against real version snapshots and task inputs."""

import json
import os
import unittest
from pathlib import Path
from unittest.mock import Mock
from uuid import UUID

from kubernetes.client.exceptions import ApiException
from psycopg.types.json import Jsonb

import test_asset_handoff
import test_auth_api
from traincloud import catalog
from traincloud.api import app
from traincloud.artifacts import run_directory, write_json
from traincloud.controller import Controller
from traincloud.jobs import JobSettings


@unittest.skipUnless(test_auth_api.TEST_DSN, "Requires a PostgreSQL test database")
class ModelLineageTests(unittest.TestCase):
    drop_schema = staticmethod(test_auth_api.AuthApiTests.drop_schema)
    bootstrap = test_auth_api.AuthApiTests.bootstrap
    login = test_auth_api.AuthApiTests.login
    create_user = test_auth_api.AuthApiTests.create_user
    seed = test_asset_handoff.HandoffTests.seed
    setUp = test_asset_handoff.HandoffTests.setUp

    def task(self, stage, model, *, resume=False, queue=None):
        body = {"stage": stage}
        if resume:
            body["resume_checkpoint_id"] = model
        else:
            body.update(config={"steps": 12}, inputs={"dataset": self.dataset, "model": model})
            if stage == "grpo":
                body["config"]["rewards"] = [{"type": "unique_characters"}]
        path = f"/api/experiments/{queue}/tasks" if queue else "/api/tasks"
        response = self.client.post(path, json=body)
        self.assertEqual(response.status_code, 202, response.text)
        return UUID(response.json()["id"])

    def write_checkpoint(self, path, step, method="full"):
        write_json(path / "commit.json", {"step": step, "training_method": method, "objective": "causal_lm"})
        write_json(path / "trainer_state.json", {"global_step": step})
        for name in ("optimizer.pt", "scheduler.pt", "rng_state.pth", "model.safetensors", "config.json", "tokenizer.json"):
            (path / name).write_bytes(b"{}")
        if method != "full":
            (path / "low_rank.safetensors").write_bytes(b"adapter")

    def test_retry_requires_a_registered_snapshot(self):
        self.dataset = self.seed("prepared_dataset")
        key = self.task("sft", self.seed("model"))
        root = Path(os.environ["ARTIFACT_ROOT"])
        directory = run_directory(root, key, 1)
        self.write_checkpoint(directory / "checkpoints" / "checkpoint-3", 3)
        with app.state.database.connect() as conn:
            run = conn.execute("UPDATE run SET status='failed' WHERE id=%s RETURNING *", (key,)).fetchone()
            write_json(directory / "published-checkpoints" / "checkpoint-2" / "commit.json", {"step": 2})
            catalog.register_checkpoints(conn, root, run)
            self.assertEqual(catalog.task_outputs(conn, key), [])
        self.assertEqual(self.client.post(f"/api/tasks/{key}/retry?resume=true").status_code, 409)
        self.assertEqual(self.client.post(f"/api/tasks/{key}/retry?resume=false").status_code, 202)

    def publish(self, run_id, steps, *, finish=False):
        root = Path(os.environ["ARTIFACT_ROOT"])
        with app.state.database.connect() as connection:
            run = connection.execute("SELECT * FROM run WHERE id = %s", (run_id,)).fetchone()
            base = run_directory(root, run_id, run["attempt"]) / "published-checkpoints"
            for step in steps:
                self.write_checkpoint(base / f"checkpoint-{step}", step, run["config"].get("training_method", "full"))
            catalog.register_checkpoints(connection, root, run)
            if finish:
                catalog.register_result(connection, run, {"model": "bundle"})
            return {row["step"]: str(row["id"]) for row in catalog.task_outputs(connection, run_id)
                    if row["source_attempt"] == run["attempt"] and "promoted_from_version_id" not in row["metadata"]}

    def tree(self, selected=None):
        response = self.client.get("/api/model-lineage", params={"version_id": selected} if selected else {})
        self.assertEqual(response.status_code, 200, response.text)
        data = response.json()
        self.assertNotIn("storage_path", response.text)
        self.assertNotIn("optimizer.pt", response.text)
        return data, {row["id"]: row for row in data["nodes"]}

    def test_lineage_and_full_resume_use_the_versions_saved_with_the_snapshot(self):
        self.dataset = self.seed("prepared_dataset")
        original = self.seed("model")
        other = self.seed("model")
        task = self.task("sft", original)
        checkpoint = self.publish(task, [3])[3]
        with app.state.database.connect() as conn:
            conn.execute("UPDATE run_asset_input SET version_id=%s WHERE run_id=%s AND slot='model'", (other, task))
        self.assertEqual(self.tree(checkpoint)[1][checkpoint]["parent_id"], original)
        detail = self.client.get("/api/asset-versions/" + checkpoint).json()
        self.assertEqual(detail["producer_inputs"]["model"]["id"], original)
        resumed = self.task("sft", checkpoint, resume=True)
        self.assertEqual(self.client.get(f"/api/tasks/{resumed}").json()["inputs"]["model"]["id"], original)

    def test_adapter_method_persists_on_checkpoint_and_resume(self):
        self.dataset = self.seed("prepared_dataset")
        response = self.client.post("/api/tasks", json={"stage": "sft", "config": {"training_method": "qlora"},
                                     "inputs": {"dataset": self.dataset, "model": self.seed("model")}})
        self.assertEqual(response.status_code, 202, response.text)
        first = self.publish(UUID(response.json()["id"]), [1])
        second = self.publish(self.task("sft", first[1], resume=True), [2], finish=True)
        _, nodes = self.tree(first[1])
        for version in (first[1], second[2], second[None]):
            self.assertEqual(nodes[version]["training_method"], "qlora")

    def test_intermediate_checkpoint_forks_survive_other_experiments_promotion_and_step_resets(self):
        self.dataset = self.seed("prepared_dataset")
        root = self.seed("model_config")
        other = self.seed("model", asset_id=UUID(root))
        base = self.task("pretrain", root)
        first = self.publish(base, [6, 3, 12], finish=True)
        queue = self.client.post("/api/experiments", json={"name": "other experiment"}).json()["id"]
        resumed = self.publish(self.task("pretrain", first[3], resume=True, queue=queue), [6, 9])
        weights = self.publish(self.task("sft", first[3]), [1, 3], finish=True)
        promoted = self.client.post(f"/api/asset-versions/{first[6]}/promote", json={"name": "best"}).json()["id"]
        aligned = self.publish(self.task("grpo", promoted), [2])
        trained = self.publish(self.task("continue-pretrain", first[None]), [1])
        data, nodes = self.tree(aligned[2])
        self.assertEqual(data["root_id"], root)
        self.assertEqual(len(data["families"]), 2)
        self.assertNotIn(other, nodes)
        self.assertNotIn(self.dataset, nodes)
        self.assertEqual(len(nodes), 13)
        self.assertIsNone(nodes[root]["parent_id"])
        for child, parent, relation in (
            (first[3], root, "initialize"), (first[6], first[3], "step"), (first[12], first[6], "step"),
            (first[None], first[12], "finish"), (resumed[6], first[3], "resume"), (resumed[9], resumed[6], "step"),
            (weights[1], first[3], "weights"), (weights[3], weights[1], "step"),
            (promoted, first[6], "promotion"), (aligned[2], promoted, "weights"), (trained[1], first[None], "weights"),
        ):
            self.assertEqual((nodes[child]["parent_id"], nodes[child]["relation"]), (parent, relation))
        self.assertEqual(nodes[resumed[9]]["start_mode"], "resume")
        self.assertEqual(nodes[resumed[6]]["experiment_name"], "other experiment")
        self.assertEqual(nodes[weights[None]]["start_mode"], "weights")
        self.assertEqual(nodes[weights[1]]["source_stage"], "sft")
        self.assertEqual(nodes[weights[1]]["training_method"], "full")
        self.assertTrue(nodes[first[3]]["can_full_resume"])
        self.assertFalse(nodes[first[12]]["can_full_resume"])
        self.assertFalse(nodes[promoted]["can_full_resume"])
        self.assertEqual(self.tree(other)[1].keys(), {other})
        self.assertEqual(self.tree(first[3])[1].keys(), nodes.keys())

    def test_retry_uses_its_own_immutable_resume_input_and_fresh_attempt_branches_at_original_model(self):
        self.dataset = self.seed("prepared_dataset")
        root = self.seed("model")
        task = self.task("sft", root)
        first = self.publish(task, [2, 4])

        def retry(resume):
            with app.state.database.connect() as connection:
                connection.execute("UPDATE run SET status='failed' WHERE id=%s", (task,))
            response = self.client.post(f"/api/tasks/{task}/retry?resume={resume}")
            self.assertEqual(response.status_code, 202, response.text)

        retry("true")
        second = self.publish(task, [6, 8])
        retry("false")
        third = self.publish(task, [2, 4])
        _, nodes = self.tree(third[4])
        self.assertEqual(nodes[second[6]]["parent_id"], first[4])
        self.assertEqual(nodes[second[6]]["relation"], "resume")
        self.assertEqual(nodes[second[8]]["source_attempt"], 2)
        self.assertEqual(nodes[third[2]]["parent_id"], root)
        self.assertEqual(nodes[third[2]]["relation"], "weights")
        self.assertEqual(nodes[third[4]]["parent_id"], third[2])

    def test_visible_family_is_complete_beyond_one_page_and_never_shared_between_users(self):
        self.assertEqual(self.tree()[0]["families"], [])
        self.dataset = self.seed("prepared_dataset")
        model = self.seed("model")
        task = self.task("continue-pretrain", model)
        versions = self.publish(task, range(1, 106))
        data, nodes = self.tree()
        self.assertEqual(len(nodes), 106)
        self.assertEqual(nodes[versions[105]]["parent_id"], versions[104])
        self.assertEqual(data["families"][0]["checkpoint_count"], 105)
        self.assertEqual(self.client.get("/api/model-lineage?version_id=" + self.dataset).status_code, 404)
        self.login("outsider")
        self.assertEqual(self.tree()[1], {})
        self.assertEqual(self.client.get("/api/model-lineage?version_id=" + model).status_code, 404)

    def test_atomic_batch_publishes_live_checkpoints_linked_to_exact_upstream_versions(self):
        raw = self.client.post("/api/datasets", content=b'{"text":"hello"}\n').json()["version_id"]
        created = self.client.post("/api/experiments", json={
            "name": "live batch",
            "tasks": [
                {"stage": "prepare-data", "inputs": {"source": raw}},
                {"stage": "prepare-model", "inputs": {"dataset": {"task_index": 0}}},
                {"stage": "pretrain", "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 1}},
                 "config": {"steps": 6}},
            ],
        })
        self.assertEqual(created.status_code, 201, created.text)
        self.client.post("/api/experiments/" + created.json()["id"] + "/start", json={}).raise_for_status()
        db = app.state.database
        with db.connect() as connection:
            runs = connection.execute("SELECT * FROM run WHERE pipeline_id=%s ORDER BY position",
                                      (created.json()["id"],)).fetchall()
            for run, result in zip(runs[:2], [{"dataset": "prepared"}, {"model_config": "config"}]):
                connection.execute("UPDATE run SET result=%s, status='succeeded' WHERE id=%s",
                                   (Jsonb(result), run["id"]))
                catalog.register_result(connection, run, result)
            root_version = str(catalog.task_outputs(connection, runs[1]["id"])[0]["id"])
        training = runs[-1]["id"]
        root = Path(os.environ["ARTIFACT_ROOT"])
        batch = Mock()
        batch.read_namespaced_job.side_effect = ApiException(status=404)
        batch.create_namespaced_job.return_value.metadata.uid = "training-job"
        controller = Controller(db, batch, None, JobSettings("demo", "worker", "pvc", "nvidia.com/gpu"), root, [])
        # First reconcile locks upstream outputs into run_asset_input, second creates the Job.
        controller.reconcile(training)
        controller.reconcile(training)
        request = json.loads((run_directory(root, training, 1) / "request.json").read_text(encoding="utf-8"))
        self.assertEqual(request["inputs"]["model"]["id"], root_version)
        self.assertNotIn("upstream", request)
        live = self.publish(training, [2])[2]
        _, nodes = self.tree(root_version)
        self.assertEqual(nodes[live]["parent_id"], root_version)
        self.assertEqual(nodes[live]["relation"], "initialize")
        self.assertTrue(nodes[live]["can_full_resume"])
        resumed = self.publish(self.task("pretrain", live, resume=True), [4])[4]
        self.assertEqual(self.tree(root_version)[1][resumed]["parent_id"], live)
