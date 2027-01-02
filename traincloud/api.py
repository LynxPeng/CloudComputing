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
from pydantic import BaseModel, ConfigDict, Field

from traincloud.database import Database
from traincloud.hot_cache import cache
from traincloud.dashboard_api import router as dashboard_router
from traincloud.billing_api import router as billing_router
from traincloud.stream_api import router as stream_router
from traincloud.operations import router as operations_router
from traincloud.hub_api import router as hub_router
from traincloud.official_examples import router as examples_router
from traincloud.gallery import router as gallery_router, admin_router as gallery_admin_router, seed_gallery
from traincloud.gallery_uploads import router as gallery_upload_router, private_router
from traincloud.accounts import AccountStore
from traincloud.asset_api import authorize_upload_collection, router as asset_router
from traincloud.auth_api import Admin, DownloadAccount, SignedIn, router as auth_router
from traincloud.artifacts import artifact_path, run_directory
from traincloud.prepare_data import MAX_UPLOAD_BYTES, PARQUET_MEDIA_TYPE
from traincloud.model_import import MAX_MODEL_BYTES, unpack_model


@asynccontextmanager
async def lifespan(app: FastAPI):
    db = Database(os.environ["DATABASE_URL"])
    db.initialize()
    seed_gallery(db)
    app.state.database = db
    app.state.accounts = AccountStore(db)
    yield


app = FastAPI(title="TrainCloud", version="0.1.0", lifespan=lifespan)
app.include_router(auth_router)
app.include_router(billing_router)
app.include_router(stream_router)
app.include_router(operations_router)
app.include_router(asset_router)
app.include_router(dashboard_router)
app.include_router(hub_router)
app.include_router(examples_router)
app.include_router(gallery_router)
app.include_router(gallery_admin_router)
app.include_router(gallery_upload_router)
app.include_router(private_router)


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, error: RequestValidationError):
    if request.url.path.startswith(("/api/admin/gallery", "/api/datasets/uploads")):
        return JSONResponse({"detail": "；".join(e["msg"] for e in error.errors()[:4])}, status_code=422)
    if request.url.path.startswith("/api/auth/") or request.url.path == "/api/admin/users":
        return JSONResponse({"detail": "Invalid account request"}, status_code=422)
    try:
        return await request_validation_exception_handler(request, error)
    except ValueError:
        # JSON numbers such as 1e400 parse as infinity. Echoing them would fail serialization.
        return JSONResponse({"detail": [{key: item[key] for key in ("loc", "msg", "type")}
                                        for item in error.errors()]}, status_code=422)


class RewardPlugin(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source: str = Field(min_length=1, max_length=32768)


@app.post("/api/rewards", status_code=status.HTTP_201_CREATED)
def upload_reward(plugin: RewardPlugin, account: Admin):
    if os.getenv("ALLOW_PYTHON_REWARDS") != "true":
        raise HTTPException(status_code=403, detail="Uploaded Python rewards are disabled on this deployment")
    return store_plugin(plugin, "plugins")


class MetricPlugin(RewardPlugin):
    """A Python evaluation function executed only by an enabled evaluation worker."""


@app.post("/api/evaluation/metrics", status_code=201)
def upload_metric(plugin: MetricPlugin, account: Admin):
    if os.getenv("ALLOW_PYTHON_METRICS") != "true":
        raise HTTPException(403, "Python evaluation plugins are disabled")
    return store_plugin(plugin, "metrics")


def store_plugin(plugin, directory):
    try:
        parsed = ast.parse(plugin.source)
    except SyntaxError as error:
        raise HTTPException(status_code=422, detail=f"Invalid Python syntax on line {error.lineno}") from error
    functions = [node.name for node in parsed.body if isinstance(node, ast.FunctionDef) and not node.name.startswith("_")]
    if not functions:
        raise HTTPException(status_code=422, detail="Provide a module-level function")
    root = Path(os.getenv("ARTIFACT_ROOT", "/artifacts"))
    target = root / directory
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
    """上传共享卷部署的原始数据。启用 HDFS 时请使用 /api/datasets/uploads 分片上传。"""
    if os.getenv("WEBHDFS_ENABLED") == "true":
        raise HTTPException(409, "当前部署使用 HDFS，请通过 /api/datasets/uploads 分片上传")
    await run_in_threadpool(authorize_upload_collection, request.app.state.database, collection_id, account.id, "dataset")
    version_id = uuid4()
    media_type = request.headers.get("content-type", "").partition(";")[0].strip().lower()
    source_format = "parquet" if media_type == PARQUET_MEDIA_TYPE else "jsonl"
    uploads = Path(os.getenv("ARTIFACT_ROOT", "/artifacts")) / "uploads"
    uploads.mkdir(parents=True, exist_ok=True)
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
        temporary.replace(uploads / f"{version_id}.{source_format}")
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    metadata = {"bytes": size, "sha256": checksum.hexdigest(), "source_format": source_format}
    await run_in_threadpool(request.app.state.database.register_asset, "dataset", version_id, account.id,
                            f"uploads/{version_id}.{source_format}", name, metadata, collection_id)
    return {"asset_id": collection_id or version_id, "version_id": version_id, **metadata}


@app.post("/api/models", status_code=status.HTTP_201_CREATED)
async def upload_model(request: Request, account: SignedIn, name: str | None = Query(None, min_length=1, max_length=128),
                       collection_id: UUID | None = None):
    await run_in_threadpool(authorize_upload_collection, request.app.state.database, collection_id, account.id, "model")
    models = Path(os.getenv("ARTIFACT_ROOT", "/artifacts")) / "models"
    models.mkdir(parents=True, exist_ok=True)
    version_id = uuid4()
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
            from traincloud.masked_lm import objective
            definition = pending / "config.json"
            if definition.stat().st_size > 1024 * 1024:
                raise ValueError("config.json too large")
            model_config = json.loads(definition.read_bytes())
            if not isinstance(model_config, dict):
                raise ValueError("Expected a model configuration object")
        except (ValueError, tarfile.TarError, OSError, EOFError) as error:
            raise HTTPException(status_code=422, detail=f"Invalid model archive: {error}") from error
        pending.rename(models / str(version_id))
    metadata = {"sha256": checksum.hexdigest(), "bytes": count, "objective": objective(model_config)}
    await run_in_threadpool(request.app.state.database.register_asset, "model", version_id, account.id,
                            f"models/{version_id}", name, metadata, collection_id)
    return {"asset_id": collection_id or version_id, "version_id": version_id, **metadata}


@app.get("/healthz")
def health(request: Request):
    with request.app.state.database.connect() as connection:
        connection.execute("SELECT 1")
    return {"status": "ok"}


@app.post("/api/tasks/{task_id}/cancel", status_code=status.HTTP_202_ACCEPTED)
def cancel(task_id: UUID, request: Request, account: SignedIn):
    result = request.app.state.database.request_cancel(task_id, account.owner_scope)
    if result is None:
        raise HTTPException(status_code=404, detail="Task not found")
    if result not in {"canceling", "canceled"}:
        raise HTTPException(status_code=409, detail=f"Task is already {result}")
    return {"status": result}


@app.post("/api/tasks/{task_id}/retry", status_code=status.HTTP_202_ACCEPTED)
def retry(task_id: UUID, request: Request, account: SignedIn, resume: bool = True):
    """resume=true 要求最新登记的检查点完整且有剩余训练步数，否则返回 409。resume=false 重新开始。"""
    try:
        attempt = request.app.state.database.retry(task_id, account.id, resume)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    if attempt is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return {"attempt": attempt, "resume": resume}


@app.get("/api/tasks/{task_id}/metrics")
def metrics(task_id: UUID, request: Request, account: SignedIn,
            attempt: int | None = Query(default=None, ge=1),
            after: int = Query(default=0, ge=0),
            limit: int = Query(default=500, ge=1, le=10000)):
    from traincloud.metric_series import read_records
    run = request.app.state.database.run(task_id, account.owner_scope)
    if run is None or (attempt is not None and attempt > run['attempt']):
        raise HTTPException(status_code=404, detail="Task attempt not found")
    selected_attempt = attempt or run['attempt']
    root = Path(os.getenv("ARTIFACT_ROOT", "/artifacts"))
    path = run_directory(root, task_id, selected_attempt) / 'metrics.jsonl'
    records, cursor = read_records(path, after, limit)
    return {'attempt': selected_attempt, 'metrics': records, 'next_cursor': cursor}


@app.get('/api/tasks/{task_id}/metrics/series')
def metric_curves(task_id: UUID, request: Request, account: SignedIn,
                  attempt: int | None = Query(default=None, ge=1),
                  keys: str | None = Query(default=None, max_length=4096),
                  max_points: int = Query(default=1000, ge=4, le=10000),
                  start_step: int | None = Query(default=None, ge=0),
                  end_step: int | None = Query(default=None, ge=0)):
    from traincloud.metric_series import curve_bundle, iter_records
    run = request.app.state.database.run(task_id, account.owner_scope)
    if run is None or (attempt is not None and attempt > run['attempt']):
        raise HTTPException(status_code=404, detail='Task attempt not found')
    if start_step is not None and end_step is not None and end_step < start_step:
        raise HTTPException(status_code=422, detail='end_step must be >= start_step')
    selected_attempt = attempt or run['attempt']
    root = Path(os.getenv('ARTIFACT_ROOT', '/artifacts'))
    path = run_directory(root, task_id, selected_attempt) / 'metrics.jsonl'
    selected_keys = {key.strip() for key in keys.split(',') if key.strip()} if keys is not None else None
    # Authorize first. A newly appended record changes the key even within the TTL.
    key = None
    if cache.addresses and path.is_file():
        stat = path.stat()
        key = cache.key("curves", account.owner_scope, task_id, selected_attempt, stat.st_mtime_ns,
                        stat.st_size, keys, max_points, start_step, end_step)
        hit = cache.get(key)
        if isinstance(hit, dict) and hit.get("attempt") == selected_attempt and "series" in hit:
            return hit
    records = (row for _, row in iter_records(path) if row is not None)
    series, invalid_metrics = curve_bundle(records, selected_keys, max_points, start_step, end_step)
    response = {'attempt': selected_attempt, 'x_axis': 'step', 'sampling': 'minmax',
                'series': series, 'invalid_metrics': invalid_metrics}
    if key:
        cache.put(key, response, 60)
    return response


@app.get("/api/tasks/{task_id}/observations")
def observations(task_id: UUID, request: Request, account: SignedIn, attempt: int | None = Query(default=None, ge=1)):
    run = request.app.state.database.run(task_id, account.owner_scope)
    if run is None or (attempt is not None and attempt > run["attempt"]):
        raise HTTPException(status_code=404, detail="Task attempt not found")
    selected_attempt = attempt or run["attempt"]
    root = Path(os.getenv("ARTIFACT_ROOT", "/artifacts"))
    directory = run_directory(root, task_id, selected_attempt)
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


@app.get("/api/tasks/{task_id}/export")
def download_model(task_id: UUID, request: Request, account: DownloadAccount):

    run = request.app.state.database.run(task_id, account.owner_scope)
    if not run or run["status"] != "succeeded" or "export" not in (run["result"] or {}):
        raise HTTPException(status_code=404, detail="Model export is not available")
    root = Path(os.getenv("ARTIFACT_ROOT", "/artifacts"))
    path = artifact_path(root, run["result"]["export"])
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Model export no longer exists")
    return FileResponse(path, media_type="application/gzip", filename=f"model-{task_id}.tar.gz")
