"""Build standard Kubernetes Jobs from cluster configuration."""

from dataclasses import dataclass, field
from pathlib import PurePosixPath
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


IMPORT_STAGES = frozenset({'import-model', 'import-dataset'})
DDP_STAGES = frozenset({"pretrain", "continue-pretrain", "sft"})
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
    queue: str = ""
    distributed_cpu: bool = False
    webhdfs: bool = False
    allow_python_metrics: bool = False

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


class TaskResources(ContainerResources):
    gpu_resource: str | None = Field(default=None, description="阶段所需 GPU 扩展资源名，纯 CPU 阶段为 null")


def default_resources(stage: str, device: str) -> ContainerResources:
    if device == "cpu":
        if stage in GPU_STAGES | IMPORT_STAGES:
            return ContainerResources(cpu_cores=1, memory_mib=1792, disk_mib=4096)
        return ContainerResources(cpu_cores=1, memory_mib=1024, disk_mib=2048)
    if stage in GPU_STAGES:
        return ContainerResources(cpu_cores=2, memory_mib=4096, disk_mib=8192)
    return ContainerResources(cpu_cores=1, memory_mib=2048, disk_mib=4096)


def job_name(run_id: UUID, attempt: int) -> str:
    return f"train-{run_id.hex}-a{attempt}"


def scope_artifacts(job, run, inputs, resume):
    """Expose only this attempt and immutable references resolved by the controller."""
    template = job["spec"]["template"]
    for resource in (job, template):
        resource["metadata"]["labels"]["traincloud.io/tenant"] = str(run["owner_id"])
    mounts = template["spec"]["containers"][0]["volumeMounts"]
    paths = set()
    for slot, item in inputs.items():
        if item["path"].startswith("hdfs-private/"):
            from traincloud.hdfs import private_source
            if slot != "source" or run["stage"] != "prepare-data" or item["format"] != "raw_dataset":
                raise ValueError("Invalid private dataset input")
            private_source(item["path"], run["owner_id"], item["id"])
            template["spec"]["containers"][0]["env"].append(
                {"name": "PRIVATE_DATASET_OWNER", "value": str(run["owner_id"])})
        elif not item["path"].startswith("hdfs-gallery/"):
            paths.add(item["path"])
    if resume:
        paths.add(resume)
    for item in inputs.values():
        if item["format"] == "model_config" and item["path"].endswith("/initialization"):
            parent = PurePosixPath(item["path"]).parent
            cache = "masked-samples" if item.get("objective") == "masked_lm" else "causal-samples"
            paths.update(str(parent / sibling) for sibling in ("preflight.json", cache))
    if run["stage"] == "evaluate" and run["config"].get("metric") == "python":
        paths.add(f"metrics/{UUID(run['config']['plugin_id'])}.py")
    if run["stage"] == "grpo":
        for reward in run["config"].get("rewards", []):
            if reward["type"] == "python":
                paths.add(f"plugins/{UUID(str(reward.get('plugin_id')))}.py")
    for path in sorted(paths):
        part = PurePosixPath(path)
        if not part.parts or part.is_absolute() or ".." in part.parts or str(part) != path or "\\" in path:
            raise ValueError("Invalid artifact subpath")
        mounts.append({"name": "artifacts", "mountPath": f"/artifacts/{path}", "subPath": path, "readOnly": True})


def training_job(run_id: UUID, attempt: int, stage: str, settings: JobSettings,
                 resources: TaskResources, *, workers: int = 1, hdfs: bool = False) -> dict:
    if stage not in CPU_STAGES | GPU_STAGES:
        raise ValueError(f"Unsupported training stage: {stage}")
    if not 1 <= attempt <= 999999:
        raise ValueError("Attempt must be between 1 and 999999")
    needs_trainer = stage in GPU_STAGES or stage in IMPORT_STAGES
    cpu_only = settings.train_device == "cpu"
    gpu = stage in GPU_STAGES and not cpu_only
    if gpu and not settings.gpu_resource:
        raise ValueError("GPU stages require a configured Kubernetes resource name")
    expected_gpu = settings.gpu_resource if gpu else None
    if resources.gpu_resource != expected_gpu:
        raise ValueError("The selected GPU resource is no longer available for this stage")

    labels = {
        "app.kubernetes.io/name": "traincloud-worker",
        "traincloud.io/run": str(run_id),
        "traincloud.io/stage": stage,
        "traincloud.io/attempt": str(attempt),
    }
    cpu = str(resources.cpu_cores)
    memory = f"{resources.memory_mib}Mi"
    disk = f"{resources.disk_mib}Mi"
    requests: dict[str, str | int] = {"cpu": cpu, "memory": memory, "ephemeral-storage": disk}
    limits: dict[str, str | int] = dict(requests)
    if gpu:
        limits[settings.gpu_resource] = 1
    output = f"runs/{run_id}/attempts/{attempt}"
    container = {
        "name": "worker",
        "image": (settings.training_image or settings.worker_image) if needs_trainer else settings.worker_image,
        "command": ["python", "-m", "traincloud.worker"],
        "args": ["--stage", stage, "--run", str(run_id), "--attempt", str(attempt)],
        "env": [
            {"name": "LOGNAME", "value": "traincloud"},
            {"name": "HOME", "value": "/tmp"},
            {"name": "OMP_NUM_THREADS", "value": cpu},
        ],
        "securityContext": {"allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]}},
        "resources": {"requests": requests, "limits": limits},
        "volumeMounts": [{"name": "artifacts", "mountPath": f"/artifacts/{output}", "subPath": output}],
    }
    if stage == "grpo" and settings.allow_python_rewards:
        container["env"].append({"name": "ALLOW_PYTHON_REWARDS", "value": "true"})
    if stage == "evaluate" and settings.allow_python_metrics:
        container["env"].append({"name": "ALLOW_PYTHON_METRICS", "value": "true"})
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
            sources = [{"configMap": {"name": name}} for name in settings.code_map.split(",")]
            volume = sources[0] if len(sources) == 1 else {"projected": {"sources": sources}}
            pod["volumes"].append({"name": "release-code", **volume})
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

    job = {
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
    if workers != 1:
        if workers != 2 or not cpu_only or not settings.distributed_cpu or stage not in DDP_STAGES:
            raise ValueError("Two-node CPU training is unavailable for this stage")
        job["spec"].update(completionMode="Indexed", completions=workers, parallelism=workers,
                           podReplacementPolicy="Failed")
        pod["affinity"] = {"podAntiAffinity": {"requiredDuringSchedulingIgnoredDuringExecution": [{
            "topologyKey": "kubernetes.io/hostname",
            "labelSelector": {"matchLabels": {"traincloud.io/run": str(run_id),
                                             "traincloud.io/attempt": str(attempt)}},
        }]}}
        container["env"].extend([
            {"name": "WORLD_SIZE", "value": str(workers)},
            {"name": "POD_IP", "valueFrom": {"fieldRef": {"fieldPath": "status.podIP"}}},
            {"name": "NODE_NAME", "valueFrom": {"fieldRef": {"fieldPath": "spec.nodeName"}}},
        ])
    if hdfs:
        if not settings.webhdfs or stage not in DDP_STAGES:
            raise ValueError("HDFS is unavailable for this stage")
        job["spec"]["template"]["metadata"]["labels"]["traincloud.io/webhdfs"] = "enabled"
    if settings.queue:
        job["metadata"]["labels"]["kueue.x-k8s.io/queue-name"] = settings.queue
        job["spec"]["suspend"] = True
    return job
