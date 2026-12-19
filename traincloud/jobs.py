"""Build standard Kubernetes Jobs from cluster configuration."""

from dataclasses import dataclass, field
from uuid import UUID


IMPORT_STAGES = frozenset({'import-model', 'import-dataset'})
POOL_LABEL = "traincloud.io/pool"
POOL_GATE = "traincloud.io/capacity"
REJECTED = "traincloud.io/rejected"
CPU_STAGES = frozenset({"prepare-data", "prepare-model"}) | IMPORT_STAGES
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
    import_environment: dict[str, str] = field(default_factory=dict)
    elastic_pool: str = ""
    nfs_server: str = ""
    nfs_path: str = ""
    code_map: str = ""


def training_job(run_id: UUID, attempt: int, stage: str, settings: JobSettings) -> dict:
    if stage not in CPU_STAGES | GPU_STAGES:
        raise ValueError(f"Unsupported training stage: {stage}")
    if not 1 <= attempt <= 999999:
        raise ValueError("Attempt must be between 1 and 999999")
    needs_trainer = stage in GPU_STAGES or stage in IMPORT_STAGES
    gpu = stage in GPU_STAGES and not settings.elastic_pool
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
        "image": (settings.training_image or settings.worker_image) if needs_trainer else settings.worker_image,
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
    if stage in IMPORT_STAGES:
        allowed = {'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'HF_MAX_MODEL_BYTES', 'HF_MAX_DATASET_BYTES'}
        if set(settings.import_environment) - allowed:
            raise ValueError('Unsupported import environment settings')
        container['env'].extend({'name': name, 'value': value} for name, value in settings.import_environment.items())
        container['env'].extend([{'name':'HF_HUB_OFFLINE','value':'0'},
                                 {'name':'TRANSFORMERS_OFFLINE','value':'0'},
                                 {'name':'HF_HUB_DISABLE_IMPLICIT_TOKEN','value':'1'},
                                 {'name':'HF_HUB_DISABLE_XET','value':'1'}])
    if needs_trainer:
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
    if settings.elastic_pool:
        if not settings.nfs_server or not settings.nfs_path.startswith("/"):
            raise ValueError("The CPU pool requires a shared artifact directory")
        labels[POOL_LABEL] = settings.elastic_pool
        # Reserve capacity for the actual stage, including the interpreter and data loaders.
        cpu, memory = ("800m", "1792Mi") if needs_trainer else ("400m", "1024Mi")
        container["resources"] = {"requests": {"cpu": cpu, "memory": memory},
                                  "limits": {"cpu": "1", "memory": memory}}
        container["env"].append({"name": "TRAIN_DEVICE", "value": "cpu"})
        pod.update(nodeSelector={POOL_LABEL: settings.elastic_pool},
                   schedulingGates=[{"name": POOL_GATE}],
                   tolerations=[{"key": POOL_LABEL, "operator": "Equal", "value": settings.elastic_pool,
                                 "effect": "NoSchedule"}],
                   volumes=[{"name": "artifacts", "nfs": {"server": settings.nfs_server,
                                                         "path": settings.nfs_path}}])
        if settings.code_map:
            pod["volumes"].append({"name": "release-code", "configMap": {"name": settings.code_map}})
            container["volumeMounts"].append({"name": "release-code", "mountPath": "/app/traincloud",
                                              "readOnly": True})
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
