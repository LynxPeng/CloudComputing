"""Asset versions, independent tasks and unified experiment queues."""

from typing import Literal
from uuid import UUID, uuid4
import json
import os
import tarfile
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask

from traincloud import catalog, infrastructure, model_lineage, tenancy
from traincloud.auth_api import DownloadAccount, SignedIn
from traincloud.artifacts import artifact_path
from traincloud.model_import import MODEL_FILE
from traincloud.jobs import ContainerResources, GPU_STAGES, TaskResources, default_resources
from traincloud.workflow import STAGE_ORDER, StageRequest, uses_python_reward


router = APIRouter(prefix="/api")
Slot = Literal["source", "dataset", "model", "baseline"]
MODEL_FORMATS = {"model", "checkpoint"}
INPUT_FORMATS = {"source": {"raw_dataset"}, "dataset": {"prepared_dataset"},
                 "model": MODEL_FORMATS, "baseline": MODEL_FORMATS}


class Name(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=128)


class PromoteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str | None = Field(None, min_length=1, max_length=128)
    target_asset_id: UUID | None = None


class TaskOutput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task_id: UUID


class ExperimentTaskRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task_index: int = Field(ge=0)


class TaskRequest(StageRequest):
    inputs: dict[Slot, UUID | TaskOutput] = Field(default_factory=dict)
    output_asset_id: UUID | None = None
    resume_checkpoint_id: UUID | None = None


class ExperimentTaskItem(StageRequest):
    inputs: dict[Slot, UUID | ExperimentTaskRef] = Field(default_factory=dict)
    output_asset_id: UUID | None = None
    resume_checkpoint_id: UUID | None = None


class CreateExperimentRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=128)
    tasks: list[ExperimentTaskItem] = Field(default_factory=list, max_length=32)


def stage_gpu_resource(stage: str) -> tuple[bool, str | None]:
    device = os.getenv("TRAIN_DEVICE", "cuda")
    gpu = os.getenv("GPU_RESOURCE", "nvidia.com/gpu")
    enabled = os.getenv("ENABLED_STAGES")
    if enabled is not None and stage not in enabled.split(","):
        return False, None
    if device not in {"cpu", "cuda"} or (device == "cuda" and stage in GPU_STAGES and not gpu):
        return False, None
    return True, (gpu if device == "cuda" and stage in GPU_STAGES else None)


class StageCapacity(BaseModel):
    gpu_resource: str | None
    capacities: list[ContainerResources] | None = Field(description="按单节点可分配总量校验，非实时空闲量。null 表示未知")


def stage_capacity(gpu: str | None) -> StageCapacity:
    nodes = infrastructure.worker_nodes()
    unknown = StageCapacity(gpu_resource=gpu, capacities=None)
    if nodes is None:
        return unknown
    # Match the placement rules used by training_job, including CPU-only imports on CUDA clusters.
    placement = "GPU" if gpu else "CPU" if os.getenv("TRAIN_DEVICE") == "cpu" else None
    selector = json.loads(os.getenv(f"{placement}_NODE_SELECTOR", "{}")) if placement else {}
    capacities = []
    for node in nodes:
        labels = node.get("metadata", {}).get("labels", {})
        if any(labels.get(key) != value for key, value in selector.items()):
            continue
        available = node.get("status", {}).get("allocatable", {})
        if gpu and not infrastructure.number(available.get(gpu)):
            continue
        if not {"cpu", "memory", "ephemeral-storage"} <= available.keys():
            return unknown
        cpu = int(infrastructure.number(available["cpu"]))
        memory = int(infrastructure.number(available["memory"]) // 2**20)
        disk = int(infrastructure.number(available["ephemeral-storage"]) // 2**20)
        if min(cpu, memory, disk) < 1:
            continue
        capacity = ContainerResources(cpu_cores=cpu, memory_mib=memory, disk_mib=disk)
        capacities.append(capacity)
    return StageCapacity(gpu_resource=gpu, capacities=capacities)


@router.get("/container-capacity")
def container_capacity(account: SignedIn) -> dict[str, StageCapacity]:
    result = {}
    for stage in STAGE_ORDER:
        enabled, gpu = stage_gpu_resource(stage)
        if enabled:
            result[stage] = stage_capacity(gpu)
    return result


def resolve_resources(step: StageRequest) -> dict:
    enabled, gpu = stage_gpu_resource(step.stage)
    if not enabled:
        raise HTTPException(422, f"{step.stage} 当前在集群中不可用，请刷新后重试")
    device = os.getenv("TRAIN_DEVICE", "cuda")
    requested = step.resources or default_resources(step.stage, device)
    workers = step.config.get("workers", 1)
    if step.config.get("dataset_storage") == "hdfs" and os.getenv("WEBHDFS_ENABLED") != "true":
        raise HTTPException(422, "当前部署未启用 HDFS")
    if workers == 2 and (device != "cpu" or os.getenv("DISTRIBUTED_CPU") != "true"):
        raise HTTPException(422, "当前部署未启用双机 CPU 训练")
    if os.getenv("KUEUE_QUEUE") and (quota := os.getenv("KUEUE_CAPACITY")):
        cap = ContainerResources.model_validate_json(quota)
        if any(getattr(requested, key) * workers > limit for key, limit in cap.model_dump().items()):
            raise HTTPException(422, "任务资源总量超过 Kueue 队列容量，请调低单节点申请")
    if step.resources is not None or workers == 2:
        capacities = stage_capacity(gpu).capacities
        if workers == 2 and capacities is not None and sum(requested.fits(cap) for cap in capacities) < workers:
            raise HTTPException(422, "双机训练要求两个不同的计算节点分别满足每个容器的资源申请")
        if capacities is not None and not any(requested.fits(cap) for cap in capacities):
            raise HTTPException(422, f"{step.stage} 没有单个计算节点能同时满足所选 CPU、内存和临时磁盘，请调整资源")
    return TaskResources(**requested.model_dump(), gpu_resource=gpu).model_dump()


@router.get("/assets")
def list_assets(request: Request, account: SignedIn, kind: Literal["dataset", "model", "report"] | None = None,
                limit: int = Query(50, ge=1, le=100), offset: int = Query(0, ge=0)):
    with request.app.state.database.connect() as connection:
        return connection.execute(
            """SELECT a.*, v.latest_version_id, v.version_count, v.latest_format FROM asset AS a
               JOIN LATERAL (SELECT id AS latest_version_id, version AS version_count, format AS latest_format FROM asset_version
                             WHERE asset_id = a.id ORDER BY version DESC LIMIT 1) AS v ON true
               WHERE (%s::uuid IS NULL OR a.owner_id = %s) AND (%s::text IS NULL OR a.kind = %s)
               ORDER BY a.created_at DESC, a.id DESC LIMIT %s OFFSET %s""",
            (account.owner_scope, account.owner_scope, kind, kind, limit, offset),
        ).fetchall()


@router.get("/model-lineage")
def model_tree(request: Request, account: SignedIn, version_id: UUID | None = None):
    with request.app.state.database.connect() as connection:
        tree = model_lineage.read_tree(connection, account.owner_scope, version_id)
    if tree is None:
        raise HTTPException(404, "Model version not found")
    return tree


@router.get("/assets/{asset_id}")
def asset_detail(asset_id: UUID, request: Request, account: SignedIn, limit: int = Query(50, ge=1, le=100),
                 offset: int = Query(0, ge=0)):
    with request.app.state.database.connect() as connection:
        asset = get_asset(connection, asset_id, account.owner_scope)
        asset["versions"] = catalog.list_versions(connection, account.owner_scope, asset_id=asset_id,
                                                  limit=limit, offset=offset)
        return asset


@router.patch("/assets/{asset_id}")
def rename_asset(asset_id: UUID, payload: Name, request: Request, account: SignedIn):
    with request.app.state.database.connect() as connection:
        get_asset(connection, asset_id, account.id)
        return connection.execute("UPDATE asset SET name = %s WHERE id = %s RETURNING *", (payload.name, asset_id)).fetchone()


def get_asset(connection, asset_id, owner_id):
    asset = connection.execute("SELECT * FROM asset WHERE id = %s AND (%s::uuid IS NULL OR owner_id = %s)",
                               (asset_id, owner_id, owner_id)).fetchone()
    if asset is None:
        raise HTTPException(404, "Asset not found")
    return asset


def authorize_upload_collection(db, collection_id, owner_id, kind):
    if collection_id is None:
        return
    with db.connect() as connection:
        asset = get_asset(connection, collection_id, owner_id)
        if asset["kind"] != kind:
            raise HTTPException(422, "Upload kind does not match the asset")


@router.get("/asset-versions")
def list_versions(request: Request, account: SignedIn, kind: Literal["dataset", "model", "report"] | None = None,
                  format: Literal["raw_dataset", "prepared_dataset", "model_config", "model", "checkpoint", "report"] | None = None,
                  limit: int = Query(50, ge=1, le=100), offset: int = Query(0, ge=0)):
    with request.app.state.database.connect() as connection:
        return catalog.list_versions(connection, account.owner_scope, kind=kind, format=format, limit=limit, offset=offset)


@router.get("/asset-versions/{version_id}")
def version_detail(version_id: UUID, request: Request, account: SignedIn):
    with request.app.state.database.connect() as connection:
        row = catalog.version(connection, version_id, account.owner_scope)
        if row is None:
            raise HTTPException(404, "Asset version not found")
        producer = row["source_run_id"]
        snapshot = row["metadata"].get("input_versions")
        if snapshot is not None:
            row["producer_inputs"] = {slot: item for slot, ref in snapshot.items()
                                      if (item := catalog.version(connection, UUID(ref), account.owner_scope)) is not None}
        else:
            row["producer_inputs"] = catalog.task_inputs(connection, producer) if producer else {}
        row["consumers"] = connection.execute(
            """SELECT r.id, r.stage, r.status, r.pipeline_id AS experiment_id, p.name AS experiment_name, i.slot
               FROM run_asset_input AS i JOIN run AS r ON r.id = i.run_id
               LEFT JOIN pipeline AS p ON p.id = r.pipeline_id
               WHERE i.version_id = %s AND (%s::uuid IS NULL OR r.owner_id = %s)
               ORDER BY r.created_at DESC, r.id DESC LIMIT 100""",
            (version_id, account.owner_scope, account.owner_scope),
        ).fetchall()
        return row


def version_storage(row):
    root = Path(os.getenv("ARTIFACT_ROOT", "/artifacts"))
    try:
        path = artifact_path(root, row["storage_path"])
    except ValueError as error:
        raise HTTPException(409, "Asset storage path is invalid") from error
    if not path.exists():
        raise HTTPException(409, "Asset files are unavailable")
    return path


@router.post("/asset-versions/{version_id}/promote", status_code=201)
def promote_version(version_id: UUID, payload: PromoteRequest, request: Request, account: SignedIn):
    if payload.target_asset_id and payload.name is not None:
        raise HTTPException(422, "Choose a new asset name or an existing target asset")
    with request.app.state.database.connect() as connection:
        source = catalog.version(connection, version_id, account.id, internal=True)
        if source is None:
            raise HTTPException(404, "Asset version not found")
        if source["format"] != "checkpoint":
            raise HTTPException(422, "Only checkpoint versions can be promoted")
        if not version_storage(source).is_dir():
            raise HTTPException(409, "Checkpoint directory is unavailable")
        target_id = payload.target_asset_id or uuid4()
        if payload.target_asset_id:
            target = get_asset(connection, target_id, account.id)
            if target["kind"] != "model":
                raise HTTPException(422, "Target asset must be a model")
        new_id = uuid4()
        catalog.add_version(
            connection, asset_id=target_id, version_id=new_id, owner_id=account.id, kind="model",
            name=payload.name or f"{source['name']} · step {source['step']}", format="model",
            path=source["storage_path"], run_id=source["source_run_id"], attempt=source["source_attempt"],
            step=source["step"], metadata={**source["metadata"], "promoted_from_version_id": str(version_id)},
        )
        return catalog.version(connection, new_id, account.id)


@router.get("/asset-versions/{version_id}/download")
def download_version(version_id: UUID, request: Request, account: DownloadAccount):
    with request.app.state.database.connect() as connection:
        row = catalog.version(connection, version_id, account.owner_scope, internal=True)
    if row is None:
        raise HTTPException(404, "Asset version not found")
    if row["format"] not in {"model", "checkpoint", "report"}:
        raise HTTPException(422, "Download supports models, checkpoints and evaluation reports")
    path = version_storage(row)
    if row["format"] == "report":
        if not path.is_file():
            raise HTTPException(409, "Report file is unavailable")
        return FileResponse(path, media_type="application/json", filename=f"report-{version_id}.json")
    if not path.is_dir():
        raise HTTPException(409, "Model directory is unavailable")
    files = sorted(item for item in path.iterdir()
                   if item.is_file() and not item.is_symlink() and MODEL_FILE.fullmatch(item.name))
    names = {item.name for item in files}
    if ("config.json" not in names or not any(name.endswith(".safetensors") for name in names)
            or not names & {"tokenizer.json", "tokenizer.model", "vocab.json"}):
        raise HTTPException(409, "Model weights, configuration or tokenizer files are unavailable")
    temporary = TemporaryDirectory(prefix="traincloud-download-")
    try:
        archive_path = Path(temporary.name) / "model.tar.gz"
        with tarfile.open(archive_path, "w:gz") as archive:
            for item in files:
                archive.add(item, arcname=f"model/{item.name}", recursive=False)
        return FileResponse(archive_path, media_type="application/gzip", filename=f"model-{version_id}.tar.gz",
                            background=BackgroundTask(temporary.cleanup))
    except BaseException:
        temporary.cleanup()
        raise


@router.post("/experiments", status_code=201)
def create_experiment(payload: CreateExperimentRequest, request: Request, account: SignedIn):
    db = request.app.state.database
    with db.connect() as connection:
        experiment = db.create_experiment_row(connection, payload.name, account.id)
        created = []
        for item in payload.tasks:
            created.append(_insert_validated_task(connection, db, item, account, experiment["id"], prior_tasks=created))
        return {**experiment, "tasks": created}


@router.get("/experiments")
def experiments(request: Request, account: SignedIn, limit: int = Query(100, ge=1, le=100),
                offset: int = Query(0, ge=0)):
    return request.app.state.database.list_experiments(account.owner_scope, limit, offset)


@router.get("/experiments/{experiment_id}")
def experiment(experiment_id: UUID, request: Request, account: SignedIn):
    exp = request.app.state.database.experiment(experiment_id, account.owner_scope)
    if exp is None:
        raise HTTPException(404, "Experiment not found")
    return exp


@router.get("/tasks")
def list_tasks(request: Request, account: SignedIn, limit: int = Query(50, ge=1, le=100),
               offset: int = Query(0, ge=0)):
    with request.app.state.database.connect() as connection:
        return connection.execute(
            """SELECT id, pipeline_id AS experiment_id, position, stage, status, attempt, message, created_at, updated_at
               FROM run WHERE (%s::uuid IS NULL OR owner_id = %s)
               ORDER BY created_at DESC, id DESC LIMIT %s OFFSET %s""",
            (account.owner_scope, account.owner_scope, limit, offset),
        ).fetchall()


@router.get("/tasks/{task_id}")
def task_detail(task_id: UUID, request: Request, account: SignedIn):
    db = request.app.state.database
    with db.connect() as connection:
        row = db._scoped_run(connection, task_id, account.owner_scope)
        if row is None:
            raise HTTPException(404, "Task not found")
        row["experiment_id"] = row.pop("pipeline_id")
        row["inputs"] = catalog.task_inputs(connection, task_id)
        row["outputs"] = catalog.task_outputs(connection, task_id)
        row["input_tasks"] = {item["slot"]: item["source_run_id"] for item in connection.execute(
            "SELECT slot, source_run_id FROM run_task_input WHERE run_id = %s", (task_id,),
        ).fetchall()}
        return row


@router.post("/tasks", status_code=202)
def create_task(payload: TaskRequest, request: Request, account: SignedIn):
    return submit_task(payload, request.app.state.database, account)


@router.post("/experiments/{experiment_id}/tasks", status_code=202)
def enqueue_task(experiment_id: UUID, payload: TaskRequest, request: Request, account: SignedIn):
    return submit_task(payload, request.app.state.database, account, experiment_id)


def submit_task(payload, db, account, experiment_id=None):
    with db.connect() as connection:
        if experiment_id is not None and db.lock_experiment(connection, experiment_id, account.id) is None:
            raise HTTPException(404, "Writable experiment queue not found")
        return _insert_validated_task(connection, db, payload, account, experiment_id)


def _insert_validated_task(connection, db, payload, account, experiment_id=None, *, prior_tasks=None):
    if payload.resume_checkpoint_id:
        config, inputs = resume_inputs(connection, db, payload, account)
        upstream = {}
    else:
        config = payload.config
    if payload.stage == "prepare-model":
        engine = config.get("architecture", "gpt2")
        if "gallery_id" in config or "gallery_version" in config:
            if not isinstance(config.get("gallery_id"), str) or type(config.get("gallery_version")) is not int:
                raise HTTPException(422, "请选择有效的模型架构版本")
            selected = connection.execute("""SELECT id FROM gallery_entry WHERE kind='architecture' AND published
                AND id=%s AND version=%s AND payload->>'engine'=%s FOR SHARE""",
                (config["gallery_id"], config["gallery_version"], engine)).fetchone()
        else:
            selected = connection.execute("""SELECT id FROM gallery_entry WHERE kind='architecture' AND published
                AND payload->>'engine'=%s LIMIT 1 FOR SHARE""", (engine,)).fetchone()
        if not selected:
            raise HTTPException(409, "架构已更新或下架，请重新选择")
    resources = resolve_resources(payload.model_copy(update={"config": config}))
    tenant = connection.execute(
        "SELECT tenant_policy FROM app_account WHERE id=%s AND enabled FOR SHARE", (account.id,),
    ).fetchone()
    if not tenant:
        raise HTTPException(401, "Sign in required")
    reason = tenancy.overflow(tenancy.TenantPolicy.model_validate(tenant["tenant_policy"]),
                              tenancy.allocations(TaskResources.model_validate(resources), config.get("workers", 1)))
    if reason:
        raise HTTPException(422, f"单任务申请超过租户配额（{reason}），请调整资源或联系管理员")
    if payload.output_asset_id:
        asset = get_asset(connection, payload.output_asset_id, account.id)
        if asset["kind"] != catalog.OUTPUTS[payload.stage][0]:
            raise HTTPException(422, "Output asset kind does not match the stage")
    if not payload.resume_checkpoint_id:
        inputs, upstream = resolve_inputs(connection, db, payload, account.owner_scope, experiment_id, prior_tasks)
    if account.role != "admin" and uses_python_reward(StageRequest(stage=payload.stage, config=config)):
        raise HTTPException(403, "Python reward execution requires administrator access")
    return db.insert_task(connection, experiment_id=experiment_id, owner_id=account.id, stage=payload.stage,
                          config=config, inputs=inputs, upstream=upstream, output_asset_id=payload.output_asset_id,
                          resources=resources)


def resolve_inputs(connection, db, payload, owner_id, experiment_id, prior_tasks=None):
    if payload.stage.startswith('import-'):
        if payload.inputs or payload.resume_checkpoint_id:
            raise HTTPException(422, 'Hub imports do not accept input assets or checkpoints')
        return {}, {}
    required = {"source"} if payload.stage == "prepare-data" else {"dataset"}
    if payload.stage not in {"prepare-data", "prepare-model"}:
        required.add("model")
    allowed = required | ({"baseline"} if payload.stage == "evaluate" else set())
    if not required <= payload.inputs.keys() <= allowed:
        raise HTTPException(422, f"Required inputs: {', '.join(sorted(required))}")
    versions, upstream = {}, {}
    for slot, reference in payload.inputs.items():
        valid_formats = INPUT_FORMATS[slot] | ({"model_config"} if slot == "model" and payload.stage == "pretrain" else set())
        if isinstance(reference, ExperimentTaskRef):
            if prior_tasks is None or not 0 <= reference.task_index < len(prior_tasks):
                raise HTTPException(422, f"Referenced task_index for {slot} must point to an earlier task in this experiment")
            source_task = prior_tasks[reference.task_index]
            format = catalog.OUTPUTS[source_task["stage"]][1]
            upstream[slot] = source_task["id"]
        elif isinstance(reference, TaskOutput):
            row = db._scoped_run(connection, reference.task_id, owner_id)
            if not row or experiment_id is None or row["pipeline_id"] != experiment_id:
                raise HTTPException(404, "Upstream task not found in this queue")
            format = catalog.OUTPUTS[row["stage"]][1]
            upstream[slot] = reference.task_id
        else:
            row = catalog.version(connection, reference, owner_id)
            if row is None:
                raise HTTPException(404, "Asset version not found")
            format = row["format"]
            if (format == "raw_dataset" and row["metadata"].get("storage") == "hdfs"
                    and os.getenv("WEBHDFS_ENABLED") != "true"):
                raise HTTPException(503, "所选原始数据版本需要 HDFS")
            versions[slot] = reference
        if format not in valid_formats:
            raise HTTPException(422, f"Incompatible asset format for {slot}")
    return versions, upstream


def resume_inputs(connection, db, payload, account):
    if payload.inputs or payload.config:
        raise HTTPException(422, "Full resume reuses the saved training inputs and configuration")
    checkpoint = catalog.version(connection, payload.resume_checkpoint_id, account.owner_scope)
    if checkpoint is None:
        raise HTTPException(404, "Checkpoint not found")
    if checkpoint["format"] != "checkpoint":
        raise HTTPException(422, "Full resume requires a checkpoint version")
    if not checkpoint["can_full_resume"]:
        raise HTTPException(422, "Checkpoint cannot resume: original training inputs or remaining steps are unavailable")
    source = db._scoped_run(connection, checkpoint["source_run_id"], account.owner_scope)
    inputs = catalog.task_inputs(connection, source["id"])
    if source["stage"] != payload.stage or not {"model", "dataset"} <= inputs.keys():
        raise HTTPException(422, "Full resume requires the original training stage and registered inputs")
    default_steps = 10 if source["stage"] == "grpo" else 20
    if checkpoint["step"] >= int(source["config"].get("steps", default_steps)):
        raise HTTPException(422, "The checkpoint is at the end of its training schedule. Use its model weights to start a new task.")
    references = {slot: version["id"] for slot, version in inputs.items() if slot != "resume"}
    return source["config"], {**references, "resume": checkpoint["id"]}
