"""HTTP entry point for the training cloud control plane."""

import ast
import json
import hashlib
import os
import tarfile
from contextlib import asynccontextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from typing import Any, Literal
from uuid import UUID, uuid4

from fastapi import FastAPI, HTTPException, Query, Request, status
from fastapi.responses import FileResponse
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field, model_validator

from traincloud.database import Database
from traincloud.artifacts import run_directory
from traincloud.prepare_data import MAX_UPLOAD_BYTES, PARQUET_MEDIA_TYPE
from traincloud.model_import import MAX_MODEL_BYTES, unpack_model


Stage = Literal["prepare-data", "prepare-model", "pretrain", "continue-pretrain", "sft", "grpo", "evaluate"]
STAGE_ORDER = {stage: position for position, stage in enumerate(Stage.__args__)}


class StageRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    stage: Stage
    config: dict[str, Any] = Field(default_factory=dict)


class PipelineRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=128)
    stages: list[StageRequest] = Field(min_length=1, max_length=7)

    @model_validator(mode="after")
    def validate_workflow(self):
        positions = [STAGE_ORDER[step.stage] for step in self.stages]
        if positions != sorted(set(positions)):
            raise ValueError("Stages must be unique and follow the training order")
        for step in self.stages:
            try:
                encoded = json.dumps(step.config, allow_nan=False)
            except (OverflowError, ValueError) as exc:
                raise ValueError("Stage config must contain finite JSON values") from exc
            if len(encoded.encode("utf-8")) > 65536:
                raise ValueError("Stage config exceeds 64 KiB")
        return self


@asynccontextmanager
async def lifespan(app: FastAPI):
    db = Database(os.environ["DATABASE_URL"])
    db.initialize()
    app.state.database = db
    yield


app = FastAPI(title="TrainCloud", version="0.1.0", lifespan=lifespan)


class RewardPlugin(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source: str = Field(min_length=1, max_length=32768)


@app.post("/api/rewards", status_code=status.HTTP_201_CREATED)
def upload_reward(plugin: RewardPlugin):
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
async def upload_dataset(request: Request):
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
    return {"asset_id": asset_id, "bytes": size, "sha256": checksum.hexdigest(), "source_format": source_format}


@app.post("/api/models", status_code=status.HTTP_201_CREATED)
async def upload_model(request: Request):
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
    return {"model_asset_id": asset_id, "sha256": checksum.hexdigest(), "bytes": count}


@app.get("/healthz")
def health(request: Request):
    with request.app.state.database.connect() as connection:
        connection.execute("SELECT 1")
    return {"status": "ok"}


@app.post("/api/pipelines", status_code=status.HTTP_202_ACCEPTED)
def submit_pipeline(payload: PipelineRequest, request: Request):
    db = request.app.state.database
    pipeline_id = db.submit(payload.name, [(item.stage, item.config) for item in payload.stages])
    return {"id": pipeline_id}


@app.get("/api/pipelines")
def pipelines(request: Request):
    return request.app.state.database.list_pipelines()


@app.get("/api/pipelines/{pipeline_id}")
def pipeline(pipeline_id: UUID, request: Request):
    result = request.app.state.database.pipeline(pipeline_id)
    if result is None:
        raise HTTPException(status_code=404, detail="Pipeline not found")
    return result


@app.post("/api/runs/{run_id}/cancel", status_code=status.HTTP_202_ACCEPTED)
def cancel(run_id: UUID, request: Request):
    result = request.app.state.database.request_cancel(run_id)
    if result is None:
        raise HTTPException(status_code=404, detail="Run not found")
    if result not in {"canceling", "canceled"}:
        raise HTTPException(status_code=409, detail=f"Run is already {result}")
    return {"status": result}


@app.post("/api/runs/{run_id}/retry", status_code=status.HTTP_202_ACCEPTED)
def retry(run_id: UUID, request: Request, resume: bool = True):
    try:
        attempt = request.app.state.database.retry(run_id, Path(os.getenv("ARTIFACT_ROOT", "/artifacts")), resume)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    if attempt is None:
        raise HTTPException(status_code=404, detail="Run not found")
    return {"attempt": attempt, "resume": resume}


@app.get("/api/runs/{run_id}/metrics")
def metrics(run_id: UUID, request: Request):
    from collections import deque

    run = request.app.state.database.run(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Run not found")
    root = Path(os.getenv("ARTIFACT_ROOT", "/artifacts"))
    path = run_directory(root, run_id, run["attempt"]) / "metrics.jsonl"
    records = []
    if path.is_file():
        with path.open(encoding="utf-8") as stream:
            for line in deque(stream, maxlen=500):
                if line.endswith("\n"):
                    records.append(json.loads(line))
    return {"attempt": run["attempt"], "metrics": records}


@app.get("/api/runs/{run_id}/observations")
def observations(run_id: UUID, request: Request, attempt: int | None = Query(default=None, ge=1)):
    run = request.app.state.database.run(run_id)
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


@app.get("/api/runs/{run_id}/export")
def download_model(run_id: UUID, request: Request):
    from traincloud.training import artifact_path

    run = request.app.state.database.run(run_id)
    if not run or run["status"] != "succeeded" or "export" not in (run["result"] or {}):
        raise HTTPException(status_code=404, detail="Model export is not available")
    root = Path(os.getenv("ARTIFACT_ROOT", "/artifacts"))
    path = artifact_path(root, run["result"]["export"])
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Model export no longer exists")
    return FileResponse(path, media_type="application/gzip", filename=f"model-{run_id}.tar.gz")
