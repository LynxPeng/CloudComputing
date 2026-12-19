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
        path = f"/api/experiments/{queue}/tasks" if queue else "/api/tasks"
        response = self.client.post(path, json=body)
        self.assertEqual(response.status_code, 202, response.text)
        return UUID(response.json()["id"])

    def publish(self, run_id, steps, *, finish=False):
        root = Path(os.environ["ARTIFACT_ROOT"])
        with app.state.database.connect() as connection:
            run = connection.execute("SELECT * FROM run WHERE id = %s", (run_id,)).fetchone()
            base = run_directory(root, run_id, run["attempt"]) / "published-checkpoints"
            for step in steps:
                write_json(base / f"checkpoint-{step}" / "commit.json", {"step": step})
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

    def test_legacy_workflow_resolves_trained_parent_by_recorded_run_and_not_dataset(self):
        db = app.state.database
        workflow = db.submit("workflow", [("prepare-model", {}), ("pretrain", {}), ("sft", {})], UUID(self.owner))
        with db.connect() as connection:
            connection.execute("UPDATE run SET publish_checkpoints=false WHERE pipeline_id=%s", (workflow,))
            runs = connection.execute("SELECT * FROM run WHERE pipeline_id=%s ORDER BY position", (workflow,)).fetchall()
            for index, run in enumerate(runs):
                result = {"model_config": "config"} if not index else {
                    "model": "bundle", "parent_model_run_id": str(runs[index - 1]["id"])}
                connection.execute("UPDATE run SET result=%s, status='succeeded' WHERE id=%s",
                                   (Jsonb(result), run["id"]))
                catalog.register_result(connection, run, result)
        data, nodes = self.tree()
        by_stage = {v["source_stage"]: v for v in nodes.values()}
        self.assertEqual(len(data["families"]), 1)
        self.assertEqual(by_stage["pretrain"]["parent_id"], by_stage["prepare-model"]["id"])
        self.assertEqual(by_stage["sft"]["parent_id"], by_stage["pretrain"]["id"])

    def test_pipeline_publishes_live_checkpoints_linked_to_the_exact_upstream_versions(self):
        db = app.state.database
        workflow = db.submit("live workflow", [("prepare-data", {}), ("prepare-model", {}),
                                               ("pretrain", {"steps": 6})], UUID(self.owner))
        with db.connect() as connection:
            runs = connection.execute("SELECT * FROM run WHERE pipeline_id=%s ORDER BY position", (workflow,)).fetchall()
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
        controller = Controller(db, batch, None, JobSettings("demo", "worker", "pvc", "gpu"), root, [])
        controller.reconcile(training)
        request = json.loads((run_directory(root, training, 1) / "request.json").read_text(encoding="utf-8"))
        self.assertTrue(request["publish_checkpoints"])
        self.assertEqual(request["upstream"][-1]["id"], str(runs[1]["id"]))
        self.assertNotIn("model", request["inputs"])  # Workflow worker reports the original parent run ID.
        live = self.publish(training, [2])[2]
        _, nodes = self.tree(root_version)
        self.assertEqual(nodes[live]["parent_id"], root_version)
        self.assertEqual(nodes[live]["relation"], "initialize")
        self.assertTrue(nodes[live]["can_full_resume"])
        resumed = self.publish(self.task("pretrain", live, resume=True), [4])[4]
        self.assertEqual(self.tree(root_version)[1][resumed]["parent_id"], live)
