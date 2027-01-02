"""Reconcile persisted training tasks with the Kubernetes Jobs that execute them."""

import json
import logging
import os
import signal
import time
from pathlib import Path
from urllib3.exceptions import HTTPError

from kubernetes import client, config
from kubernetes.client.exceptions import ApiException
from psycopg.types.json import Jsonb

from traincloud.artifacts import run_directory, write_json
from traincloud.output_validation import verify_output
from traincloud import catalog, tenancy
from traincloud.database import Database
from traincloud.jobs import (CPU_STAGES, GPU_STAGES, JobSettings, TaskResources,
                             job_name, training_job, scope_artifacts)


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
                """SELECT id FROM run r WHERE status = 'canceling' OR (stage = ANY(%s)
                    AND status IN ('waiting', 'submitted', 'pending', 'running')
                    AND NOT EXISTS (SELECT FROM reconcile_retry d WHERE d.run_id=r.id
                                    AND d.attempt=r.attempt AND d.next_at>now())
                    AND (status <> 'waiting' OR NOT EXISTS (
                        SELECT FROM run_task_input i JOIN run p ON p.id=i.source_run_id
                        WHERE i.run_id=r.id AND p.status <> 'succeeded'
                    ) OR EXISTS (
                        SELECT FROM run_task_input i JOIN run p ON p.id=i.source_run_id
                        WHERE i.run_id=r.id AND p.status IN ('failed','canceled','blocked')
                    )))
                    ORDER BY updated_at, position, id LIMIT 50""", (self.enabled_stages,),
            ).fetchall()
        for run in runs:
            if should_stop():
                return
            try:
                self.reconcile(run["id"])
            except (ApiException, HTTPError, OSError, ValueError):
                log.exception("Could not reconcile run %s", run["id"])

    def reconcile(self, run_id):
        # Commit the quota reservation before creating any external resource. Re-read
        # under lock so a cancellation or another controller can win between phases.
        if self._reconcile(run_id):
            self._reconcile(run_id)

    def _reconcile(self, run_id):
        with self.db.connect() as connection:
            candidate = connection.execute("SELECT pipeline_id FROM run WHERE id = %s", (run_id,)).fetchone()
            if candidate is None:
                return
            queue = None
            if candidate["pipeline_id"] is not None:
                queue = self.db.lock_experiment(connection, candidate["pipeline_id"], skip_locked=True)
                if queue is None or not queue["started_at"]:
                    return
            run = connection.execute(
                """SELECT *, EXISTS (SELECT 1 FROM training_usage u WHERE u.run_id=run.id
                     AND u.attempt=run.attempt AND u.settled_at IS NULL) AS reserved FROM run WHERE id = %s
                   AND status IN ('waiting', 'submitted', 'pending', 'running', 'canceling')
                   AND (status='canceling' OR NOT EXISTS (
                       SELECT FROM reconcile_retry d WHERE d.run_id=run.id AND d.attempt=run.attempt AND d.next_at>now()
                   ))
                   FOR UPDATE SKIP LOCKED""", (run_id,),
            ).fetchone()
            if run is None:
                return
            if run["status"] != "waiting":
                try:
                    catalog.register_checkpoints(connection, self.root, run)
                except OSError:
                    log.warning("Checkpoint directory unavailable for %s", run_id, exc_info=True)
            if run["status"] == "canceling":
                self.cancel(connection, run)
                return
            readiness = catalog.resolve_task_inputs(connection, run_id)
            if readiness in {"waiting", "blocked"}:
                self.update(connection, run_id, readiness, message="正在等待上游任务输出"
                            if readiness == "waiting" else "所选上游任务未发布所需的输出版本。")
            if readiness != "ready":
                # Persist resolved versions before creating a Job in a separate reconciliation.
                return

            namespace = self.settings.namespace
            name = job_name(run_id, run["attempt"])
            directory = run_directory(self.root, run_id, run["attempt"])
            if queue and not run["reserved"] and not run["job_uid"]:
                # The queue lock also covers a reservation committed before the Job UID is known.
                active = connection.execute("""
                    SELECT count(*) AS n FROM run r WHERE r.pipeline_id=%s AND r.id<>%s AND
                    (r.status IN ('submitted','pending','running','canceling') OR EXISTS (
                       SELECT FROM training_usage u WHERE u.run_id=r.id AND u.attempt=r.attempt AND u.settled_at IS NULL
                    ))""", (queue["id"], run_id)).fetchone()["n"]
                if active >= queue["max_parallelism"]:
                    self.update(connection, run_id, "waiting", message="等待实验队列的并发名额")
                    return
            if not run["reserved"] and not run["job_uid"]:
                resources = TaskResources.model_validate(run["resources"])
                reason = tenancy.reserve(connection, run, resources)
                if reason:
                    self.update(connection, run_id, "waiting", message=reason)
                    return
                connection.execute("UPDATE run SET message=NULL WHERE id=%s", (run_id,))
                return True
            try:
                job = self.batch.read_namespaced_job(name, namespace, _request_timeout=10)
            except ApiException as error:
                if error.status != 404:
                    raise
                if run["job_uid"] is not None:
                    self.update(connection, run_id, "failed", message="The Kubernetes Job is missing")
                    return
                try:
                    resources = TaskResources.model_validate(run["resources"])
                    job_spec = training_job(run_id, run["attempt"], run["stage"], self.settings, resources,
                                            workers=run["config"].get("workers", 1),
                                            hdfs=run["config"].get("dataset_storage") == "hdfs")
                except ValueError as exc:
                    self.update(connection, run_id, "failed", message=str(exc))
                    return
                inputs = catalog.worker_inputs(connection, run_id)
                if (self.settings.webhdfs and run["stage"] == "prepare-data"
                        and inputs.get("source", {}).get("path", "").startswith(("gallery/", "hdfs-gallery/", "hdfs-private/"))):
                    template = job_spec["spec"]["template"]
                    template["metadata"]["labels"]["traincloud.io/webhdfs"] = "enabled"
                    template["spec"]["containers"][0]["env"].append({"name": "GALLERY_HDFS", "value": "true"})
                resume = run["resume_checkpoint"] or inputs.get("resume", {}).get("path")
                try:
                    scope_artifacts(job_spec, run, inputs, resume)
                except ValueError as error:
                    self.update(connection, run_id, "failed", message=str(error))
                    return
                try:
                    write_json(directory / "request.json", {
                        "stage": run["stage"], "config": run["config"],
                        "inputs": inputs,
                        "resume_checkpoint": resume,
                    })
                except OSError as error:
                    self.defer(connection, run, "request", f"写入任务清单失败（{type(error).__name__}）")
                    return
                try:
                    job = self.batch.create_namespaced_job(namespace, job_spec, _request_timeout=10)
                except (ApiException, HTTPError, OSError) as error:
                    status = getattr(error, "status", None)
                    if status in {400, 401, 404, 405, 413, 415, 422}:
                        self.update(connection, run_id, "failed", message=f"Kubernetes rejected Job ({status})")
                    elif status in {403, 429}:
                        self.defer(connection, run, "denied", f"Kubernetes 拒绝创建 Job ({status})")
                    else:
                        # Timeout, conflict or server error: never give away a possibly live Job's quota.
                        self.defer(connection, run, "unknown", f"Job 创建结果待核对 ({status or '连接异常'})")
                    return
                self.update(connection, run_id, "submitted", uid=job.metadata.uid)
                return

            if (job.metadata.labels or {}).get("traincloud.io/run") != str(run_id):
                self.update(connection, run_id, "failed", message="Job name is owned by another run")
                return
            if run["job_uid"] is not None and job.metadata.uid != run["job_uid"]:
                self.update(connection, run_id, "failed", message="The Kubernetes Job UID changed")
                return

            uid = job.metadata.uid
            pods = self.core.list_namespaced_pod(
                namespace, label_selector=f"job-name={name}", _request_timeout=10,
            ).items
            tenancy.observe(connection, run, pods, uid)
            conditions = {item.type: item for item in job.status.conditions or [] if item.status == "True"}
            if "Complete" in conditions:
                result_path = directory / "result.json"
                try:
                    result = json.loads(result_path.read_text(encoding="utf-8"))
                    if not isinstance(result, dict):
                        raise ValueError("Result must be a JSON object")
                    verify_output(self.root, directory, run["stage"], run["config"], result,
                                  catalog.worker_inputs(connection, run_id))
                except (OSError, ValueError) as error:
                    self.defer(connection, run, "output", f"产物校验失败：{error}", uid)
                    return
                catalog.register_result(connection, run, result)
                self.update(connection, run_id, "succeeded", uid, result=result)
            elif "Failed" in conditions:
                failed = conditions["Failed"]
                self.update(connection, run_id, "failed", uid, failed.message or failed.reason)
            elif (pods and all(pod.status.phase in {"Succeeded", "Failed"} for pod in pods)
                  and getattr(getattr(job, "spec", None), "suspend", False) is not True):
                # Pod termination can precede a terminal Job condition. Keep this attempt
                # in execution until Kubernetes confirms it, without publishing outputs early.
                self.update(connection, run_id, "running", uid, "计算进程已结束，正在等待 Kubernetes 确认作业结果")
            else:
                active = next((pod for pod in pods if pod.status.phase == "Running"), None)
                waiting_reason = next((condition.message for pod in pods for condition in pod.status.conditions or []
                                       if condition.type == "PodScheduled" and condition.status == "False"), None)
                if getattr(getattr(job, "spec", None), "suspend", False) is True:
                    waiting_reason = f"等待 Kueue 队列 {self.settings.queue} 分配资源"
                self.update(connection, run_id, "running" if active else "pending", uid, waiting_reason)

    def cancel(self, connection, run):
        run_id = run["id"]
        name = job_name(run_id, run["attempt"])
        namespace = self.settings.namespace
        try:
            job = self.batch.read_namespaced_job(name, namespace, _request_timeout=10)
        except ApiException as error:
            if error.status != 404:
                raise
            self.update(connection, run_id, "canceled")
            return
        if ((job.metadata.labels or {}).get("traincloud.io/run") != str(run_id)
                or (run["job_uid"] and job.metadata.uid != run["job_uid"])):
            self.update(connection, run_id, "canceled", message="A different Job owns the expected name")
            return
        if run["reserved"]:
            pods = self.core.list_namespaced_pod(
                namespace, label_selector=f"job-name={name}", _request_timeout=10,
            ).items
            tenancy.observe(connection, run, pods, job.metadata.uid, cancel=True)
        if job.metadata.deletion_timestamp is None:
            self.batch.delete_namespaced_job(name, namespace, body=client.V1DeleteOptions(
                preconditions=client.V1Preconditions(uid=job.metadata.uid), propagation_policy="Foreground",
            ), _request_timeout=10)
        self.update(connection, run_id, "canceling", job.metadata.uid)

    def defer(self, connection, run, reason, message, uid=None):
        previous = connection.execute(
            "SELECT failures FROM reconcile_retry WHERE run_id=%s AND attempt=%s AND reason=%s",
            (run["id"], run["attempt"], reason)).fetchone()
        failures = previous["failures"] + 1 if previous else 1
        if reason != "unknown" and failures >= 3:
            self.update(connection, run["id"], "failed", uid, f"{message}，连续 {failures} 次失败")
            return
        delay = 2 ** min(failures + 1, 6)
        if failures >= 3:
            log.warning("Job outcome still unknown for %s after %d checks", run["id"], failures)
        self.update(connection, run["id"], "running" if uid else "waiting", uid,
                    f"{message}，第 {failures} 次，{delay} 秒后复查")
        connection.execute(
            """INSERT INTO reconcile_retry(run_id,attempt,reason,failures,next_at)
               VALUES (%s,%s,%s,%s,clock_timestamp()+%s*interval '1 second')""",
            (run["id"], run["attempt"], reason, failures, delay))

    @staticmethod
    def update(connection, run_id, state, uid=None, message=None, result=None):
        connection.execute("DELETE FROM reconcile_retry WHERE run_id=%s", (run_id,))
        if state in {"succeeded", "failed", "canceled", "blocked"}:
            tenancy.settle(connection, run_id, state)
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


def job_settings():
    device = os.getenv("TRAIN_DEVICE", "cuda")
    placement = "CPU" if device == "cpu" else "GPU"
    return JobSettings(
        namespace=os.environ["POD_NAMESPACE"],
        worker_image=os.environ["WORKER_IMAGE"],
        training_image=os.getenv("TRAINING_IMAGE"),
        train_device=device,
        code_map=os.getenv("TRAINCLOUD_CODE_MAP", ""),
        queue=os.getenv("KUEUE_QUEUE", ""),
        distributed_cpu=os.getenv("DISTRIBUTED_CPU") == "true",
        webhdfs=os.getenv("WEBHDFS_ENABLED") == "true",
        nfs_server=os.getenv("ARTIFACT_NFS_SERVER", ""),
        nfs_path=os.getenv("ARTIFACT_NFS_PATH", ""),
        allow_python_rewards=os.getenv("ALLOW_PYTHON_REWARDS") == "true",
        allow_python_metrics=os.getenv("ALLOW_PYTHON_METRICS") == "true",
        tracking_uri=os.getenv("MLFLOW_TRACKING_URI"),
        import_environment={name: os.environ['HUB_IMPORT_' + name] for name in
                            ('HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'HF_MAX_MODEL_BYTES', 'HF_MAX_DATASET_BYTES')
                            if 'HUB_IMPORT_' + name in os.environ},
        gpu_limits={name: int(os.environ[name]) for name in
                    ("MAX_MODEL_PARAMETERS", "MAX_TRAIN_BATCH_SIZE", "MAX_SEQUENCE_LENGTH") if name in os.environ},
        artifacts_claim=os.environ["ARTIFACTS_CLAIM"],
        gpu_resource=os.getenv("GPU_RESOURCE", "nvidia.com/gpu"),
        runtime_class=os.getenv("RUNTIME_CLASS"),
        node_selector=json.loads(os.getenv(f"{placement}_NODE_SELECTOR", "{}")),
        tolerations=tuple(json.loads(os.getenv(f"{placement}_TOLERATIONS", "[]"))),
        image_pull_secrets=tuple(filter(None, os.getenv("WORKER_IMAGE_PULL_SECRETS", "").split(","))),
    )


def main():
    logging.basicConfig(level=logging.INFO)
    settings = job_settings()
    config.load_incluster_config()
    database = Database(os.environ["DATABASE_URL"])
    database.initialize()
    enabled_stages = os.getenv("ENABLED_STAGES", "prepare-data").split(",")
    if not set(enabled_stages) <= CPU_STAGES | GPU_STAGES:
        raise ValueError("ENABLED_STAGES contains an unknown stage")
    controller = Controller(database, client.BatchV1Api(), client.CoreV1Api(), settings,
                            Path(os.getenv("ARTIFACT_ROOT", "/artifacts")), enabled_stages)
    if os.getenv("STREAM_ENABLED") == "true":
        from threading import Thread
        from traincloud.streaming import monitor
        Thread(target=monitor, args=(database, controller.root), daemon=True).start()
    reconcile_until_stopped(controller)


if __name__ == "__main__":
    main()
