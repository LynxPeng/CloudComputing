"""HTTP entry point for the training cloud control plane."""

import ast
import json
import hashlib
import os
import tarfile
from contextlib import asynccontextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from uuid import UUID, uuid4

from fastapi import FastAPI, HTTPException, Query, Request, status
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field, model_validator

from traincloud.database import Database
from traincloud.dashboard_api import router as dashboard_router
from traincloud.hub_api import router as hub_router
from traincloud.official_examples import router as examples_router
from traincloud.accounts import AccountStore
from traincloud.asset_api import authorize_upload_collection, resolve_profile, router as asset_router
from traincloud.auth_api import Admin, DownloadAccount, SignedIn, router as auth_router
from traincloud.artifacts import run_directory
from traincloud.prepare_data import MAX_UPLOAD_BYTES, PARQUET_MEDIA_TYPE
from traincloud.model_import import MAX_MODEL_BYTES, unpack_model
from traincloud.workflow import STAGE_ORDER, StageRequest, uses_python_reward


class PipelineRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=128)
    stages: list[StageRequest] = Field(min_length=1, max_length=7)

    @model_validator(mode="after")
    def validate_workflow(self):
        if any(step.stage.startswith('import-') for step in self.stages):
            raise ValueError('Hub imports are independent tasks or queue tasks, not training pipeline stages')
        positions = [STAGE_ORDER[step.stage] for step in self.stages]
        if positions != sorted(set(positions)):
            raise ValueError("Stages must be unique and follow the training order")
        return self


@asynccontextmanager
async def lifespan(app: FastAPI):
    db = Database(os.environ["DATABASE_URL"])
    db.initialize()
    app.state.database = db
    app.state.accounts = AccountStore(db)
    yield


app = FastAPI(title="TrainCloud", version="0.1.0", lifespan=lifespan)
app.include_router(auth_router)
app.include_router(asset_router)
app.include_router(dashboard_router)
app.include_router(hub_router)
app.include_router(examples_router)


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, error: RequestValidationError):
    if request.url.path.startswith("/api/auth/") or request.url.path == "/api/admin/users":
        return JSONResponse({"detail": "Invalid account request"}, status_code=422)
    return await request_validation_exception_handler(request, error)


class RewardPlugin(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source: str = Field(min_length=1, max_length=32768)


@app.post("/api/rewards", status_code=status.HTTP_201_CREATED)
def upload_reward(plugin: RewardPlugin, account: Admin):
    if os.getenv("ALLOW_PYTHON_REWARDS") != "true":
        raise HTTPException(status_code=403, detail="Uploaded Python rewards are disabled on this deployment")
    try:
        parsed = ast.parse(plugin.source)
    except SyntaxError as error:
        raise HTTPException(status_code=422, detail=f"Invalid Python syntax on line {error.lineno}") from error
    functions = [node.name for node in parsed.body if isinstance(node, ast.FunctionDef) and not node.name.startswith("_")]
    if not functions:
        raise HTTPException(status_code=422, detail="Provide a module-level reward function")
    root = Path(os.getenv("ARTIFACT_ROOT", "/artifacts"))
    target = root / "plugins"
    target.mkdir(parents=True, exist_ok=True)
    plugin_id = uuid4()
    content = plugin.source.encode("utf-8")
    with NamedTemporaryFile(dir=target, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
    temporary.replace(target / f"{plugin_id}.py")
    return {"plugin_id": plugin_id, "sha256": hashlib.sha256(content).hexdigest(), "functions": functions}


@app.post("/api/datasets", status_code=status.HTTP_201_CREATED)
async def upload_dataset(request: Request, account: SignedIn, name: str | None = Query(None, min_length=1, max_length=128),
                         collection_id: UUID | None = None):
    await run_in_threadpool(authorize_upload_collection, request.app.state.database, collection_id, account.id, "dataset")
    uploads = Path(os.getenv("ARTIFACT_ROOT", "/artifacts")) / "uploads"
    uploads.mkdir(parents=True, exist_ok=True)
    asset_id = uuid4()
    media_type = request.headers.get("content-type", "").partition(";")[0].strip().lower()
    source_format = "parquet" if media_type == PARQUET_MEDIA_TYPE else "jsonl"
    checksum = hashlib.sha256()
    size = 0
    temporary = None
    try:
        with NamedTemporaryFile(dir=uploads, delete=False) as stream:
            temporary = Path(stream.name)
            async for chunk in request.stream():
                size += len(chunk)
                if size > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="Dataset upload exceeds 16 MiB")
                checksum.update(chunk)
                stream.write(chunk)
            stream.flush()
            os.fsync(stream.fileno())
        if size == 0:
            raise HTTPException(status_code=400, detail="Dataset is empty")
        temporary.replace(uploads / f"{asset_id}.{source_format}")
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    metadata = {"bytes": size, "sha256": checksum.hexdigest(), "source_format": source_format}
    await run_in_threadpool(request.app.state.database.register_asset, "dataset", asset_id, account.id,
                            f"uploads/{asset_id}.{source_format}", name, metadata, collection_id)
    return {"asset_id": asset_id, "asset_version_id": asset_id, "collection_id": collection_id or asset_id, **metadata}


@app.post("/api/models", status_code=status.HTTP_201_CREATED)
async def upload_model(request: Request, account: SignedIn, name: str | None = Query(None, min_length=1, max_length=128),
                       collection_id: UUID | None = None):
    await run_in_threadpool(authorize_upload_collection, request.app.state.database, collection_id, account.id, "model")
    models = Path(os.getenv("ARTIFACT_ROOT", "/artifacts")) / "models"
    models.mkdir(parents=True, exist_ok=True)
    asset_id = uuid4()
    count = 0
    checksum = hashlib.sha256()
    with TemporaryDirectory(dir=models) as temporary:
        staging = Path(temporary)
        archive = staging / "input.tar.gz"
        with archive.open("wb") as stream:
            async for chunk in request.stream():
                count += len(chunk)
                if count > MAX_MODEL_BYTES:
                    raise HTTPException(status_code=413, detail="Model archive exceeds 512 MiB")
                checksum.update(chunk)
                stream.write(chunk)
        pending = staging / "model"
        pending.mkdir()
        try:
            await run_in_threadpool(unpack_model, archive, pending)
        except (ValueError, tarfile.TarError, OSError, EOFError) as error:
            raise HTTPException(status_code=422, detail=f"Invalid model archive: {error}") from error
        pending.rename(models / str(asset_id))
    metadata = {"sha256": checksum.hexdigest(), "bytes": count}
    await run_in_threadpool(request.app.state.database.register_asset, "model", asset_id, account.id,
                            f"models/{asset_id}", name, metadata, collection_id)
    return {"model_asset_id": asset_id, "asset_version_id": asset_id, "collection_id": collection_id or asset_id, **metadata}


@app.get("/healthz")
def health(request: Request):
    with request.app.state.database.connect() as connection:
        connection.execute("SELECT 1")
    return {"status": "ok"}


@app.post("/api/pipelines", status_code=status.HTTP_202_ACCEPTED)
def submit_pipeline(payload: PipelineRequest, request: Request, account: SignedIn):
    db = request.app.state.database
    if account.owner_scope is not None:
        for step in payload.stages:
            authorize_stage_inputs(db, step, account.id)
    profiles = {item.stage: resolve_profile(item) for item in payload.stages}
    pipeline_id = db.submit(payload.name, [(item.stage, item.config) for item in payload.stages], account.id,
                            profiles=profiles)
    return {"id": pipeline_id}


def authorize_stage_inputs(db: Database, step: StageRequest, owner_id: UUID):
    config = step.config
    for key, kind in (("asset_id", "dataset"), ("model_asset_id", "model")):
        if key in config and not db.owns_asset(kind, config_uuid(config, key), owner_id):
            raise HTTPException(404, f"Referenced {kind} was not found")
    for key in ("dataset_run_id", "model_run_id", "baseline_model_run_id"):
        if key in config and db.run(config_uuid(config, key), owner_id) is None:
            raise HTTPException(404, "Referenced run was not found")
    if uses_python_reward(step):
        raise HTTPException(403, "Python reward execution requires administrator access")


def config_uuid(config: dict, key: str) -> UUID:
    try:
        return UUID(str(config[key]))
    except ValueError as error:
        raise HTTPException(422, f"{key} must be a UUID") from error


@app.get("/api/pipelines")
def pipelines(request: Request, account: SignedIn):
    return request.app.state.database.list_pipelines(account.owner_scope)


@app.get("/api/pipelines/{pipeline_id}")
def pipeline(pipeline_id: UUID, request: Request, account: SignedIn):
    result = request.app.state.database.pipeline(pipeline_id, account.owner_scope)
    if result is None:
        raise HTTPException(status_code=404, detail="Pipeline not found")
    return result


@app.post("/api/tasks/{run_id}/cancel", status_code=status.HTTP_202_ACCEPTED)
@app.post("/api/runs/{run_id}/cancel", status_code=status.HTTP_202_ACCEPTED)
def cancel(run_id: UUID, request: Request, account: SignedIn):
    result = request.app.state.database.request_cancel(run_id, account.owner_scope)
    if result is None:
        raise HTTPException(status_code=404, detail="Run not found")
    if result not in {"canceling", "canceled"}:
        raise HTTPException(status_code=409, detail=f"Run is already {result}")
    return {"status": result}


@app.post("/api/tasks/{run_id}/retry", status_code=status.HTTP_202_ACCEPTED)
@app.post("/api/runs/{run_id}/retry", status_code=status.HTTP_202_ACCEPTED)
def retry(run_id: UUID, request: Request, account: SignedIn, resume: bool = True):
    try:
        attempt = request.app.state.database.retry(run_id, account.owner_scope,
                                                     Path(os.getenv("ARTIFACT_ROOT", "/artifacts")), resume)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    if attempt is None:
        raise HTTPException(status_code=404, detail="Run not found")
    return {"attempt": attempt, "resume": resume}


@app.get("/api/tasks/{run_id}/metrics")
@app.get("/api/runs/{run_id}/metrics")
def metrics(run_id: UUID, request: Request, account: SignedIn,
            attempt: int | None = Query(default=None, ge=1),
            after: int | None = Query(default=None, ge=0),
            limit: int = Query(default=500, ge=1, le=10000)):
    from traincloud.metric_series import read_records
    run = request.app.state.database.run(run_id, account.owner_scope)
    if run is None or (attempt is not None and attempt > run['attempt']):
        raise HTTPException(status_code=404, detail="Run attempt not found")
    selected_attempt = attempt or run['attempt']
    root = Path(os.getenv("ARTIFACT_ROOT", "/artifacts"))
    path = run_directory(root, run_id, selected_attempt) / 'metrics.jsonl'
    records, cursor = read_records(path, after, limit)
    return {'attempt': selected_attempt, 'metrics': records, 'next_cursor': cursor}


@app.get('/api/tasks/{run_id}/metrics/series')
@app.get('/api/runs/{run_id}/metrics/series')
def metric_curves(run_id: UUID, request: Request, account: SignedIn,
                  attempt: int | None = Query(default=None, ge=1),
                  keys: str | None = Query(default=None, max_length=4096),
                  max_points: int = Query(default=1000, ge=4, le=10000),
                  start_step: int | None = Query(default=None, ge=0),
                  end_step: int | None = Query(default=None, ge=0)):
    from traincloud.metric_series import curve_series, iter_records
    run = request.app.state.database.run(run_id, account.owner_scope)
    if run is None or (attempt is not None and attempt > run['attempt']):
        raise HTTPException(status_code=404, detail='Run attempt not found')
    if start_step is not None and end_step is not None and end_step < start_step:
        raise HTTPException(status_code=422, detail='end_step must be >= start_step')
    selected_attempt = attempt or run['attempt']
    root = Path(os.getenv('ARTIFACT_ROOT', '/artifacts'))
    path = run_directory(root, run_id, selected_attempt) / 'metrics.jsonl'
    selected_keys = {key.strip() for key in keys.split(',') if key.strip()} if keys is not None else None
    records = (row for _, row in iter_records(path) if row is not None)
    return {'attempt': selected_attempt, 'x_axis': 'step', 'sampling': 'minmax',
            'series': curve_series(records, selected_keys, max_points, start_step, end_step)}


@app.get("/api/tasks/{run_id}/observations")
@app.get("/api/runs/{run_id}/observations")
def observations(run_id: UUID, request: Request, account: SignedIn, attempt: int | None = Query(default=None, ge=1)):
    run = request.app.state.database.run(run_id, account.owner_scope)
    if run is None or (attempt is not None and attempt > run["attempt"]):
        raise HTTPException(status_code=404, detail="Run attempt not found")
    selected_attempt = attempt or run["attempt"]
    root = Path(os.getenv("ARTIFACT_ROOT", "/artifacts"))
    directory = run_directory(root, run_id, selected_attempt)
    log_limit = 64 * 1024
    log = None
    truncated = False
    try:
        with (directory / "worker.log").open("rb") as stream:
            end = stream.seek(0, os.SEEK_END)
            truncated = end > log_limit
            stream.seek(max(0, end - log_limit))
            tail = stream.read(log_limit)
            if truncated and b"\n" in tail:
                tail = tail.split(b"\n", 1)[1]
            log = tail.decode("utf-8", errors="replace")
    except FileNotFoundError:
        pass

    samples = []
    if run["stage"] == "grpo":
        try:
            with (directory / "rollouts.jsonl").open(encoding="utf-8") as stream:
                samples = [json.loads(line) for line in stream if line.endswith("\n")]
        except FileNotFoundError:
            pass
    return {"attempt": selected_attempt, "log": log, "log_truncated": truncated, "rollouts": samples}


@app.get("/api/tasks/{run_id}/export")
@app.get("/api/runs/{run_id}/export")
def download_model(run_id: UUID, request: Request, account: DownloadAccount):
    from traincloud.training import artifact_path

    run = request.app.state.database.run(run_id, account.owner_scope)
    if not run or run["status"] != "succeeded" or "export" not in (run["result"] or {}):
        raise HTTPException(status_code=404, detail="Model export is not available")
    root = Path(os.getenv("ARTIFACT_ROOT", "/artifacts"))
    path = artifact_path(root, run["result"]["export"])
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Model export no longer exists")
    return FileResponse(path, media_type="application/gzip", filename=f"model-{run_id}.tar.gz")
