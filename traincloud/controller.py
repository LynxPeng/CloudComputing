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
from traincloud import catalog
from traincloud.database import Database
from traincloud.jobs import CPU_STAGES, GPU_STAGES, POOL_GATE, REJECTED, JobSettings, training_job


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
            candidate = connection.execute(
                "SELECT p.id, p.mode FROM run AS r LEFT JOIN pipeline AS p ON p.id = r.pipeline_id WHERE r.id = %s",
                (run_id,),
            ).fetchone()
            if candidate is None:
                return
            if candidate["mode"] == "queue" and self.db.lock_queue(connection, candidate["id"], skip_locked=True) is None:
                return
            run = connection.execute(
                """SELECT * FROM run WHERE id = %s
                   AND status IN ('waiting', 'submitted', 'pending', 'running', 'canceling')
                   FOR UPDATE SKIP LOCKED""", (run_id,),
            ).fetchone()
            if run is None:
                return
            if run["publish_checkpoints"] and run["status"] != "waiting":
                catalog.register_checkpoints(connection, self.root, run)
            if run["status"] == "canceling":
                self.cancel(connection, run)
                return
            predecessors = connection.execute(
                "SELECT id, stage, status, attempt, result FROM run WHERE pipeline_id = %s AND position < %s ORDER BY position",
                (run["pipeline_id"], run["position"]),
            ).fetchall()
            if candidate["mode"] == "workflow" and any(prior["status"] in {"failed", "canceled", "blocked"}
                                                        for prior in predecessors):
                self.update(connection, run_id, "blocked", message="An upstream run did not succeed")
                return
            if any(prior["status"] in {"waiting", "submitted", "pending", "running", "canceling"} for prior in predecessors):
                self.update(connection, run_id, "waiting", message="Waiting for earlier tasks in the queue")
                return
            if candidate["mode"] == "queue":
                readiness = catalog.resolve_task_inputs(connection, run_id)
                if readiness in {"waiting", "blocked"}:
                    self.update(connection, run_id, readiness, message="Waiting for the selected task output"
                                if readiness == "waiting" else "The selected task did not publish its output")
                if readiness != "ready":
                    # Persist resolved versions before creating a Job in a separate reconciliation.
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
                if candidate["mode"] == "workflow":
                    # Preserve the workflow worker's existing run-based request and result contract.
                    catalog.record_workflow_inputs(connection, run, predecessors)
                    inputs = {}
                else:
                    inputs = catalog.worker_inputs(connection, run_id)
                write_json(directory / "request.json", {
                    "stage": run["stage"], "config": run["config"],
                    "inputs": inputs, "publish_checkpoints": run["publish_checkpoints"],
                    "resume_checkpoint": run["resume_checkpoint"] or inputs.get("resume", {}).get("path"),
                    "upstream": [{"id": str(row["id"]), "stage": row["stage"], "result": row["result"]}
                                 for row in predecessors if candidate["mode"] == "workflow"],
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
                catalog.register_result(connection, run, result)
                self.update(connection, run_id, "succeeded", uid, result=result)
            elif "Failed" in conditions:
                failed = conditions["Failed"]
                self.update(connection, run_id, "failed", uid, failed.message or failed.reason)
            else:
                pods = self.core.list_namespaced_pod(
                    namespace, label_selector=f"job-name={name}", _request_timeout=10,
                ).items
                if self.settings.elastic_pool:
                    for pod in pods:
                        reason = (pod.metadata.annotations or {}).get(REJECTED)
                        if reason and any(g.name == POOL_GATE for g in pod.spec.scheduling_gates or []):
                            self.batch.delete_namespaced_job(name, namespace, body=client.V1DeleteOptions(
                                preconditions=client.V1Preconditions(uid=uid), propagation_policy="Foreground",
                            ), _request_timeout=10)
                            self.update(connection, run_id, "failed", uid, reason)
                            return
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
        elastic_pool=os.getenv("ELASTIC_POOL", ""),
        code_map=os.getenv("TRAINCLOUD_CODE_MAP", ""),
        nfs_server=os.getenv("ARTIFACT_NFS_SERVER", ""),
        nfs_path=os.getenv("ARTIFACT_NFS_PATH", ""),
        allow_python_rewards=os.getenv("ALLOW_PYTHON_REWARDS") == "true",
        tracking_uri=os.getenv("MLFLOW_TRACKING_URI"),
        import_environment={name: os.environ['HUB_IMPORT_' + name] for name in
                            ('HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'HF_MAX_MODEL_BYTES', 'HF_MAX_DATASET_BYTES')
                            if 'HUB_IMPORT_' + name in os.environ},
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
    catalog.backfill(database, controller.root)
    reconcile_until_stopped(controller)


if __name__ == "__main__":
    main()
