"""Build standard Kubernetes Jobs from cluster configuration."""

from dataclasses import dataclass, field
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


IMPORT_STAGES = frozenset({'import-model', 'import-dataset'})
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
    train_device: str = "cuda"
    nfs_server: str = ""
    nfs_path: str = ""
    code_map: str = ""

    def __post_init__(self):
        if self.train_device not in {"cpu", "cuda"}:
            raise ValueError("TRAIN_DEVICE must be cpu or cuda")
        if self.train_device == "cpu" and not self.node_selector:
            raise ValueError("CPU_NODE_SELECTOR must select dedicated worker nodes")
        if self.nfs_server or self.nfs_path:
            if not self.nfs_server or not self.nfs_path.startswith("/"):
                raise ValueError("NFS requires a server and an absolute artifact path")


class ContainerResources(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    cpu_cores: int = Field(ge=1, le=2**31 - 1, description="整核 CPU，虚拟机上按 vCPU 计")
    memory_mib: int = Field(ge=1, le=2**31 - 1, description="容器内存，单位 MiB")
    disk_mib: int = Field(ge=1, le=2**31 - 1, description="本地临时磁盘，单位 MiB，不含共享产物卷")

    def fits(self, capacity: "ContainerResources") -> bool:
        return (self.cpu_cores <= capacity.cpu_cores and self.memory_mib <= capacity.memory_mib
                and self.disk_mib <= capacity.disk_mib)


class ContainerProfile(BaseModel):
    id: str
    name: str
    cpu_request: str
    cpu_limit: str | None
    memory_request: str
    memory_limit: str
    gpu_resource: str | None
    disk_mib: int | None = Field(default=None, ge=1)

    @classmethod
    def custom(cls, resources: ContainerResources, gpu_resource: str | None):
        cpu = str(resources.cpu_cores)
        memory = f"{resources.memory_mib}Mi"
        return cls(id="custom", name="自定义", cpu_request=cpu, cpu_limit=cpu,
                   memory_request=memory, memory_limit=memory, disk_mib=resources.disk_mib,
                   gpu_resource=gpu_resource)


def container_profiles(stage: str, device: str, gpu_resource: str,
                       settings: JobSettings | None = None) -> list[ContainerProfile]:
    """The first profile preserves the original Job defaults, including legacy runs."""
    gpu = gpu_resource if device == "cuda" and stage in GPU_STAGES else None
    if device == "cpu":
        cpu, memory = ("800m", "1792Mi") if stage in GPU_STAGES | IMPORT_STAGES else ("400m", "1024Mi")
        standard = ContainerProfile(id="standard", name="标准", cpu_request=cpu, cpu_limit="1",
                                    memory_request=memory, memory_limit=memory, gpu_resource=None)
    else:
        defaults = settings or JobSettings
        standard = ContainerProfile(id="standard", name="标准", cpu_request=defaults.cpu_request, cpu_limit=None,
                                    memory_request=defaults.memory_request, memory_limit=defaults.memory_limit,
                                    gpu_resource=gpu)
    compute_memory = "3Gi" if device == "cpu" else "4Gi"
    extra_memory = "4Gi" if device == "cpu" else "6Gi"
    return [
        standard,
        ContainerProfile(id="compute", name="计算增强", cpu_request="1500m", cpu_limit="2",
                         memory_request=compute_memory, memory_limit=compute_memory, gpu_resource=gpu),
        ContainerProfile(id="memory", name="内存增强", cpu_request="1", cpu_limit="1",
                         memory_request=extra_memory, memory_limit=extra_memory, gpu_resource=gpu),
    ]


def job_name(run_id: UUID, attempt: int) -> str:
    return f"train-{run_id.hex}-a{attempt}"


def training_job(run_id: UUID, attempt: int, stage: str, settings: JobSettings,
                 profile: ContainerProfile | None = None) -> dict:
    if stage not in CPU_STAGES | GPU_STAGES:
        raise ValueError(f"Unsupported training stage: {stage}")
    if not 1 <= attempt <= 999999:
        raise ValueError("Attempt must be between 1 and 999999")
    needs_trainer = stage in GPU_STAGES or stage in IMPORT_STAGES
    cpu_only = settings.train_device == "cpu"
    gpu = stage in GPU_STAGES and not cpu_only
    if gpu and not settings.gpu_resource:
        raise ValueError("GPU stages require a configured Kubernetes resource name")
    if profile is None:
        profile = container_profiles(stage, settings.train_device, settings.gpu_resource, settings)[0]
    if profile.gpu_resource != (settings.gpu_resource if gpu else None):
        raise ValueError("The selected GPU resource is no longer available for this stage")

    labels = {
        "app.kubernetes.io/name": "traincloud-worker",
        "traincloud.io/run": str(run_id),
        "traincloud.io/stage": stage,
        "traincloud.io/attempt": str(attempt),
    }
    limits: dict[str, str | int] = {"memory": profile.memory_limit}
    if profile.cpu_limit:
        limits["cpu"] = profile.cpu_limit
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
            "requests": {"cpu": profile.cpu_request, "memory": profile.memory_request},
            "limits": limits,
        },
        "volumeMounts": [{"name": "artifacts", "mountPath": "/artifacts"}],
    }
    if profile.disk_mib is not None:
        for quantities in container["resources"].values():
            quantities["ephemeral-storage"] = f"{profile.disk_mib}Mi"
        container["env"].append({"name": "OMP_NUM_THREADS", "value": profile.cpu_request})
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
    if cpu_only:
        container["env"].append({"name": "TRAIN_DEVICE", "value": "cpu"})
        if settings.nfs_server:
            pod["volumes"] = [{"name": "artifacts", "nfs": {"server": settings.nfs_server,
                                                            "path": settings.nfs_path}}]
        if settings.code_map:
            pod["volumes"].append({"name": "release-code", "configMap": {"name": settings.code_map}})
            container["volumeMounts"].append({"name": "release-code", "mountPath": "/app/traincloud",
                                              "readOnly": True})
    if gpu and settings.runtime_class:
        pod["runtimeClassName"] = settings.runtime_class
    if (cpu_only or gpu) and settings.node_selector:
        pod["nodeSelector"] = dict(settings.node_selector)
    if (cpu_only or gpu) and settings.tolerations:
        pod["tolerations"] = [dict(toleration) for toleration in settings.tolerations]
    if settings.image_pull_secrets:
        pod["imagePullSecrets"] = [{"name": name} for name in settings.image_pull_secrets]

    return {
        "apiVersion": "batch/v1",
        "kind": "Job",
        "metadata": {
            "name": job_name(run_id, attempt),
            "namespace": settings.namespace,
            "labels": labels,
        },
        "spec": {
            "backoffLimit": 0,
            "activeDeadlineSeconds": settings.deadline_seconds,
            "template": {"metadata": {"labels": dict(labels)}, "spec": pod},
        },
    }
