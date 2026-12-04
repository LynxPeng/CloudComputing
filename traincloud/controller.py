"""Reconcile persisted training runs with the Kubernetes Jobs that execute them."""

import json
import logging
import os
import signal
import time
from pathlib import Path

from kubernetes import client, config
from kubernetes.client.exceptions import ApiException
from psycopg.types.json import Jsonb

from traincloud.artifacts import run_directory, write_json
from traincloud.database import Database
from traincloud.jobs import CPU_STAGES, GPU_STAGES, JobSettings, training_job


log = logging.getLogger(__name__)


class Controller:
    def __init__(self, database, batch_api, core_api, settings, root, enabled_stages):
        self.db = database
        self.batch = batch_api
        self.core = core_api
        self.settings = settings
        self.root = root
        self.enabled_stages = enabled_stages

    def tick(self, should_stop):
        with self.db.connect() as connection:
            runs = connection.execute(
                """SELECT id FROM run WHERE status = 'canceling' OR (stage = ANY(%s)
                    AND status IN ('waiting', 'submitted', 'pending', 'running'))
                    ORDER BY updated_at, id LIMIT 50""", (self.enabled_stages,),
            ).fetchall()
        for run in runs:
            if should_stop():
                return
            try:
                self.reconcile(run["id"])
            except (ApiException, OSError, ValueError):
                log.exception("Could not reconcile run %s", run["id"])

    def reconcile(self, run_id):
        with self.db.connect() as connection:
            run = connection.execute(
                """SELECT * FROM run WHERE id = %s
                   AND status IN ('waiting', 'submitted', 'pending', 'running', 'canceling')
                   FOR UPDATE SKIP LOCKED""", (run_id,),
            ).fetchone()
            if run is None:
                return
            if run["status"] == "canceling":
                self.cancel(connection, run)
                return
            predecessors = connection.execute(
                "SELECT id, stage, status, result FROM run WHERE pipeline_id = %s AND position < %s ORDER BY position",
                (run["pipeline_id"], run["position"]),
            ).fetchall()
            if any(prior["status"] in {"failed", "canceled", "blocked"} for prior in predecessors):
                self.update(connection, run_id, "blocked", message="An upstream run did not succeed")
                return
            if any(prior["status"] != "succeeded" for prior in predecessors):
                self.update(connection, run_id, "waiting", message="Waiting for upstream outputs")
                return

            namespace = self.settings.namespace
            job_spec = training_job(run_id, run["attempt"], run["stage"], self.settings)
            name = job_spec["metadata"]["name"]
            directory = run_directory(self.root, run_id, run["attempt"])
            try:
                job = self.batch.read_namespaced_job(name, namespace, _request_timeout=10)
            except ApiException as error:
                if error.status != 404:
                    raise
                if run["job_uid"] is not None:
                    self.update(connection, run_id, "failed", message="The Kubernetes Job is missing")
                    return
                write_json(directory / "request.json", {
                    "stage": run["stage"], "config": run["config"],
                    "resume_checkpoint": run["resume_checkpoint"],
                    "upstream": [{"id": str(row["id"]), "stage": row["stage"], "result": row["result"]}
                                 for row in predecessors],
                })
                job = self.batch.create_namespaced_job(namespace, job_spec, _request_timeout=10)
                self.update(connection, run_id, "submitted", uid=job.metadata.uid)
                return

            if (job.metadata.labels or {}).get("traincloud.io/run") != str(run_id):
                self.update(connection, run_id, "failed", message="Job name is owned by another run")
                return
            if run["job_uid"] is not None and job.metadata.uid != run["job_uid"]:
                self.update(connection, run_id, "failed", message="The Kubernetes Job UID changed")
                return

            uid = job.metadata.uid
            conditions = {item.type: item for item in job.status.conditions or [] if item.status == "True"}
            if "Complete" in conditions:
                result_path = directory / "result.json"
                try:
                    result = json.loads(result_path.read_text(encoding="utf-8"))
                    if not isinstance(result, dict):
                        raise ValueError("Result must be a JSON object")
                except (OSError, ValueError) as error:
                    self.update(connection, run_id, "failed", uid, f"Invalid result manifest: {error}")
                    return
                self.update(connection, run_id, "succeeded", uid, result=result)
            elif "Failed" in conditions:
                failed = conditions["Failed"]
                self.update(connection, run_id, "failed", uid, failed.message or failed.reason)
            else:
                pods = self.core.list_namespaced_pod(
                    namespace, label_selector=f"job-name={name}", _request_timeout=10,
                ).items
                active = next((pod for pod in pods if pod.status.phase == "Running"), None)
                waiting_reason = next((condition.message for pod in pods for condition in pod.status.conditions or []
                                       if condition.type == "PodScheduled" and condition.status == "False"), None)
                self.update(connection, run_id, "running" if active else "pending", uid, waiting_reason)

    def cancel(self, connection, run):
        run_id = run["id"]
        name = f"train-{run_id.hex}-a{run['attempt']}"
        namespace = self.settings.namespace
        try:
            job = self.batch.read_namespaced_job(name, namespace, _request_timeout=10)
        except ApiException as error:
            if error.status != 404:
                raise
            self.update(connection, run_id, "canceled")
            return
        if (job.metadata.labels or {}).get("traincloud.io/run") != str(run_id):
            self.update(connection, run_id, "canceled", message="A different Job owns the expected name")
            return
        if job.metadata.deletion_timestamp is None:
            self.batch.delete_namespaced_job(name, namespace, body=client.V1DeleteOptions(
                preconditions=client.V1Preconditions(uid=job.metadata.uid), propagation_policy="Foreground",
            ), _request_timeout=10)
        self.update(connection, run_id, "canceling", job.metadata.uid)

    @staticmethod
    def update(connection, run_id, state, uid=None, message=None, result=None):
        connection.execute(
            """UPDATE run SET status = %s, job_uid = COALESCE(%s, job_uid), message = %s,
               result = %s, updated_at = now() WHERE id = %s""",
            (state, uid, message, Jsonb(result) if result is not None else None, run_id),
        )


def reconcile_until_stopped(controller):
    stopping = False

    def stop(_signal, _frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, stop)
    while not stopping:
        controller.tick(lambda: stopping)
        if not stopping:
            time.sleep(2)


def main():
    logging.basicConfig(level=logging.INFO)
    config.load_incluster_config()
    database = Database(os.environ["DATABASE_URL"])
    database.initialize()
    settings = JobSettings(
        namespace=os.environ["POD_NAMESPACE"],
        worker_image=os.environ["WORKER_IMAGE"],
        training_image=os.getenv("TRAINING_IMAGE"),
        allow_python_rewards=os.getenv("ALLOW_PYTHON_REWARDS") == "true",
        tracking_uri=os.getenv("MLFLOW_TRACKING_URI"),
        gpu_limits={name: int(os.environ[name]) for name in
                    ("MAX_MODEL_PARAMETERS", "MAX_TRAIN_BATCH_SIZE", "MAX_SEQUENCE_LENGTH") if name in os.environ},
        artifacts_claim=os.environ["ARTIFACTS_CLAIM"],
        gpu_resource=os.getenv("GPU_RESOURCE", "nvidia.com/gpu"),
        runtime_class=os.getenv("RUNTIME_CLASS"),
        node_selector=json.loads(os.getenv("GPU_NODE_SELECTOR", "{}")),
        tolerations=tuple(json.loads(os.getenv("GPU_TOLERATIONS", "[]"))),
        image_pull_secrets=tuple(filter(None, os.getenv("WORKER_IMAGE_PULL_SECRETS", "").split(","))),
    )
    enabled_stages = os.getenv("ENABLED_STAGES", "prepare-data").split(",")
    if not set(enabled_stages) <= CPU_STAGES | GPU_STAGES:
        raise ValueError("ENABLED_STAGES contains an unknown stage")
    controller = Controller(database, client.BatchV1Api(), client.CoreV1Api(), settings,
                            Path(os.getenv("ARTIFACT_ROOT", "/artifacts")), enabled_stages)
    reconcile_until_stopped(controller)


if __name__ == "__main__":
    main()
