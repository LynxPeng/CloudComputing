"""Build standard Kubernetes Jobs from cluster configuration."""

from dataclasses import dataclass, field
from uuid import UUID


CPU_STAGES = frozenset({"prepare-data", "prepare-model"})
GPU_STAGES = frozenset({"pretrain", "continue-pretrain", "sft", "grpo", "evaluate"})


@dataclass(frozen=True)
class JobSettings:
    namespace: str
    worker_image: str
    artifacts_claim: str
    gpu_resource: str
    runtime_class: str | None = None
    node_selector: dict[str, str] = field(default_factory=dict)
    tolerations: tuple[dict[str, str], ...] = ()
    image_pull_secrets: tuple[str, ...] = ()
    cpu_request: str = "250m"
    memory_request: str = "512Mi"
    memory_limit: str = "4Gi"
    deadline_seconds: int = 14400
    training_image: str | None = None
    allow_python_rewards: bool = False
    tracking_uri: str | None = None
    gpu_limits: dict[str, int] = field(default_factory=dict)


def training_job(run_id: UUID, attempt: int, stage: str, settings: JobSettings) -> dict:
    if stage not in CPU_STAGES | GPU_STAGES:
        raise ValueError(f"Unsupported training stage: {stage}")
    if not 1 <= attempt <= 999999:
        raise ValueError("Attempt must be between 1 and 999999")
    gpu = stage in GPU_STAGES
    if gpu and not settings.gpu_resource:
        raise ValueError("GPU stages require a configured Kubernetes resource name")

    labels = {
        "app.kubernetes.io/name": "traincloud-worker",
        "traincloud.io/run": str(run_id),
        "traincloud.io/stage": stage,
        "traincloud.io/attempt": str(attempt),
    }
    limits: dict[str, str | int] = {"memory": settings.memory_limit}
    if gpu:
        limits[settings.gpu_resource] = 1
    container = {
        "name": "worker",
        "image": (settings.training_image or settings.worker_image) if gpu else settings.worker_image,
        "command": ["python", "-m", "traincloud.worker"],
        "args": ["--stage", stage, "--run", str(run_id), "--attempt", str(attempt)],
        "env": [{"name": "LOGNAME", "value": "traincloud"}, {"name": "HOME", "value": "/tmp"}],
        "securityContext": {"allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]}},
        "resources": {
            "requests": {"cpu": settings.cpu_request, "memory": settings.memory_request},
            "limits": limits,
        },
        "volumeMounts": [{"name": "artifacts", "mountPath": "/artifacts"}],
    }
    if stage == "grpo" and settings.allow_python_rewards:
        container["env"].append({"name": "ALLOW_PYTHON_REWARDS", "value": "true"})
    if settings.tracking_uri:
        container["env"].append({"name": "MLFLOW_TRACKING_URI", "value": settings.tracking_uri})
    if gpu:
        for variable in ("MAX_MODEL_PARAMETERS", "MAX_TRAIN_BATCH_SIZE", "MAX_SEQUENCE_LENGTH"):
            if variable in settings.gpu_limits:
                container["env"].append({"name": variable, "value": str(settings.gpu_limits[variable])})
    pod = {
        "restartPolicy": "Never",
        "automountServiceAccountToken": False,
        "securityContext": {
            "runAsNonRoot": True,
            "runAsUser": 10001,
            "runAsGroup": 10001,
            "fsGroup": 10001,
            "seccompProfile": {"type": "RuntimeDefault"},
        },
        "containers": [container],
        "volumes": [{"name": "artifacts", "persistentVolumeClaim": {
            "claimName": settings.artifacts_claim,
        }}],
    }
    if gpu and settings.runtime_class:
        pod["runtimeClassName"] = settings.runtime_class
    if gpu and settings.node_selector:
        pod["nodeSelector"] = dict(settings.node_selector)
    if gpu and settings.tolerations:
        pod["tolerations"] = [dict(toleration) for toleration in settings.tolerations]
    if settings.image_pull_secrets:
        pod["imagePullSecrets"] = [{"name": name} for name in settings.image_pull_secrets]

    return {
        "apiVersion": "batch/v1",
        "kind": "Job",
        "metadata": {
            "name": f"train-{run_id.hex}-a{attempt}",
            "namespace": settings.namespace,
            "labels": labels,
        },
        "spec": {
            "backoffLimit": 0,
            "activeDeadlineSeconds": settings.deadline_seconds,
            "template": {"metadata": {"labels": dict(labels)}, "spec": pod},
        },
    }
