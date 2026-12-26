"""Hub imports share the persistent task lifecycle and account ownership."""
import json
import os
from pathlib import Path
from uuid import UUID
from fastapi import APIRouter, HTTPException, Request
from traincloud.auth_api import SignedIn
from traincloud.asset_api import TaskRequest, submit_task, task_detail
from traincloud.huggingface_import import ModelImport, DatasetImport
from traincloud.jobs import ContainerResources
from traincloud.training_config import SCHEMAS
from traincloud.artifacts import run_directory

router = APIRouter(prefix='/api')


class ModelImportRequest(ModelImport):
    resources: ContainerResources | None = None


class DatasetImportRequest(DatasetImport):
    resources: ContainerResources | None = None


def import_request(stage, payload):
    return TaskRequest(stage=stage, config=payload.model_dump(exclude={"resources"}), resources=payload.resources)


@router.post('/imports/huggingface/model', status_code=202)
def submit_model(payload: ModelImportRequest, request: Request, account: SignedIn):
    return submit_task(import_request("import-model", payload), request.app.state.database, account)


@router.post('/imports/huggingface/dataset', status_code=202)
def submit_dataset(payload: DatasetImportRequest, request: Request, account: SignedIn):
    return submit_task(import_request("import-dataset", payload), request.app.state.database, account)


@router.get('/imports/{task_id}')
def import_status(task_id: UUID, request: Request, account: SignedIn):
    row = task_detail(task_id, request, account)
    if row['stage'] not in {'import-model', 'import-dataset'}:
        raise HTTPException(404, 'Import task not found')
    path = run_directory(Path(os.getenv('ARTIFACT_ROOT', '/artifacts')), task_id, row['attempt']) / 'import-progress.json'
    row['progress'] = json.loads(path.read_text()) if path.is_file() else None
    return row


@router.get('/training/config-schema/{stage}')
def training_schema(stage: str, account: SignedIn):
    if stage not in SCHEMAS:
        raise HTTPException(404, 'Unknown training stage')
    schema = SCHEMAS[stage].model_json_schema()
    if os.getenv("DISTRIBUTED_CPU") != "true" or os.getenv("TRAIN_DEVICE") != "cpu":
        schema["properties"].pop("workers", None)
    if os.getenv("WEBHDFS_ENABLED") != "true":
        schema["properties"].pop("dataset_storage", None)
    return {'stage': stage, 'schema': schema,
            'limits': {key: int(os.environ[key]) for key in ('MAX_MODEL_PARAMETERS', 'MAX_TRAIN_BATCH_SIZE', 'MAX_SEQUENCE_LENGTH') if key in os.environ}}


@router.get('/tasks/{task_id}/training-config')
def effective_training_config(task_id: UUID, request: Request, account: SignedIn):
    row = task_detail(task_id, request, account)
    if row['stage'] not in SCHEMAS:
        raise HTTPException(404, 'Not a training task')
    path = run_directory(Path(os.getenv('ARTIFACT_ROOT', '/artifacts')), task_id, row['attempt']) / 'effective-training-config.json'
    return {'task_id': str(task_id), 'attempt': row['attempt'], 'requested': row['config'],
            'effective': json.loads(path.read_text()) if path.is_file() else None}
