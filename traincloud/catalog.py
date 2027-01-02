"""Versioned assets and lineage backed by PostgreSQL and the artifact volume."""

import os
from pathlib import Path
from uuid import uuid5

from psycopg.types.json import Jsonb

from traincloud.artifacts import artifact_path, checkpoint_manifest, run_directory


TRAINING_STAGES = frozenset({"pretrain", "continue-pretrain", "sft", "grpo"})

OUTPUTS = {
    'import-model': ('model', 'model', 'model'),
    'import-dataset': ('dataset', 'prepared_dataset', 'dataset'),
    "prepare-data": ("dataset", "prepared_dataset", "dataset"),
    "prepare-model": ("model", "model_config", "model_config"),
    "pretrain": ("model", "model", "model"),
    "continue-pretrain": ("model", "model", "model"),
    "sft": ("model", "model", "model"),
    "grpo": ("model", "model", "model"),
    "evaluate": ("report", "report", "report"),
}

VERSION_FIELDS = "v.id, v.asset_id, v.version, v.format, v.source_run_id, v.source_attempt, v.step, v.metadata, v.created_at"

PUBLIC_FIELDS = VERSION_FIELDS + """, a.name, a.kind,
    r.stage AS source_stage,
    CASE WHEN r.config ? 'steps' THEN jsonb_build_object('steps', r.config->'steps') END AS source_config,
    (v.metadata->'input_versions') ?& ARRAY['model','dataset'] AS registered_inputs"""
PUBLIC_JOINS = "asset_version AS v JOIN asset AS a ON a.id = v.asset_id LEFT JOIN run AS r ON r.id = v.source_run_id"


def describe_version(row):
    if row is None:
        return None
    config = row.pop("source_config") or {}
    registered = row.pop("registered_inputs")
    stage = row["source_stage"]
    training = stage in TRAINING_STAGES
    steps = config.get("steps", 10 if stage == "grpo" else 20) if training else None
    row["source_total_steps"] = steps if type(steps) is int and steps > 0 else None
    row["can_full_resume"] = bool(row["format"] == "checkpoint" and training and registered
                                  and row["step"] is not None and row["source_total_steps"] is not None
                                  and row["step"] < row["source_total_steps"])
    return row


def require_resume(checkpoint, source):
    if not checkpoint["can_full_resume"] or not source or source["id"] != checkpoint["source_run_id"]:
        raise ValueError("Checkpoint cannot resume: original inputs or remaining steps are unavailable")
    root = Path(os.getenv("ARTIFACT_ROOT", "/artifacts"))
    try:
        path = artifact_path(root, checkpoint["storage_path"])
    except (OSError, RuntimeError) as error:
        raise ValueError("Checkpoint storage is unavailable") from error
    config = source["config"]
    from traincloud.training_config import validate_training
    validate_training(source["stage"], config)
    commit = checkpoint_manifest(path, config.get("workers", 1))
    if (not commit or commit["step"] != checkpoint["step"]
            or commit["training_method"] != config.get("training_method", "full")
            or commit["objective"] != checkpoint["metadata"].get("objective")):
        raise ValueError("Checkpoint files are incomplete or inconsistent with the saved training state")


def retry_checkpoint(connection, run):
    """A later attempt supersedes older progress even if it has a smaller step number."""
    published = connection.execute(
        """SELECT id FROM asset_version WHERE source_run_id = %s AND format = 'checkpoint'
           ORDER BY source_attempt DESC, step DESC LIMIT 1""", (run["id"],),
    ).fetchone()
    if not published:
        raise ValueError("No registered checkpoint is available. Choose a fresh retry.")
    snapshot = version(connection, published["id"], run["owner_id"], internal=True)
    if snapshot is None:
        raise ValueError("Checkpoint unavailable")
    require_resume(snapshot, run)
    return snapshot["storage_path"]


def list_versions(connection, owner_id, *, kind=None, format=None, asset_id=None, limit=50, offset=0):
    rows = connection.execute(
        f"""SELECT {PUBLIC_FIELDS} FROM {PUBLIC_JOINS}
            WHERE (%s::uuid IS NULL OR a.owner_id = %s)
              AND (%s::text IS NULL OR a.kind = %s) AND (%s::text IS NULL OR v.format = %s)
              AND (%s::uuid IS NULL OR v.asset_id = %s)
            ORDER BY v.created_at DESC, v.version DESC, v.id DESC LIMIT %s OFFSET %s""",
        (owner_id, owner_id, kind, kind, format, format, asset_id, asset_id, limit, offset),
    ).fetchall()
    return [describe_version(row) for row in rows]


def add_version(connection, *, asset_id, version_id, owner_id, kind, name, format, path,
                run_id=None, attempt=None, step=None, metadata=None):
    connection.execute(
        "INSERT INTO asset (id, owner_id, kind, name) VALUES (%s, %s, %s, %s) ON CONFLICT (id) DO NOTHING",
        (asset_id, owner_id, kind, name),
    )
    connection.execute("SELECT id FROM asset WHERE id = %s FOR UPDATE", (asset_id,))
    connection.execute(
        """INSERT INTO asset_version (id, asset_id, version, format, storage_path, source_run_id,
                                     source_attempt, step, metadata)
           SELECT %s, %s, COALESCE(MAX(version), 0) + 1, %s, %s, %s, %s, %s, %s
           FROM asset_version WHERE asset_id = %s ON CONFLICT (id) DO NOTHING""",
        (version_id, asset_id, format, path, run_id, attempt, step, Jsonb(metadata or {}), asset_id),
    )


def register_upload(connection, kind, asset_id, owner_id, path, name=None, metadata=None, collection_id=None):
    add_version(connection, asset_id=collection_id or asset_id, version_id=asset_id, owner_id=owner_id, kind=kind,
                name=name or f"{kind} {str(asset_id)[:8]}", format="raw_dataset" if kind == "dataset" else "model",
                path=path, metadata=metadata)


def version(connection, version_id, owner_id, *, internal=False):
    fields = PUBLIC_FIELDS + (", v.storage_path" if internal else "")
    return describe_version(connection.execute(
        f"""SELECT {fields} FROM {PUBLIC_JOINS}
            WHERE v.id = %s AND (%s::uuid IS NULL OR a.owner_id = %s)""", (version_id, owner_id, owner_id),
    ).fetchone())


def task_inputs(connection, run_id, *, internal=False):
    fields = VERSION_FIELDS + (", v.storage_path" if internal else "")
    rows = connection.execute(
        f"""SELECT i.slot, {fields} FROM run_asset_input AS i JOIN asset_version AS v ON v.id = i.version_id
            WHERE i.run_id = %s ORDER BY i.slot""", (run_id,),
    ).fetchall()
    return {row.pop("slot"): row for row in rows}


def task_outputs(connection, run_id):
    rows = connection.execute(f"SELECT {PUBLIC_FIELDS} FROM {PUBLIC_JOINS} WHERE v.source_run_id = %s "
                              "ORDER BY v.source_attempt, v.created_at, v.id", (run_id,)).fetchall()
    return [describe_version(row) for row in rows]


def attach_inputs(connection, run_id, inputs):
    with connection.cursor() as cursor:
        cursor.executemany("INSERT INTO run_asset_input (run_id, slot, version_id) VALUES (%s, %s, %s)",
                           [(run_id, slot, version_id) for slot, version_id in inputs.items()])


def resolve_task_inputs(connection, run_id):
    rows = connection.execute(
        """SELECT i.slot, r.stage, r.status, r.id, r.attempt FROM run_task_input AS i
           JOIN run AS r ON r.id = i.source_run_id
           WHERE i.run_id = %s AND NOT EXISTS (
             SELECT 1 FROM run_asset_input AS a WHERE a.run_id = i.run_id AND a.slot = i.slot
           )""", (run_id,),
    ).fetchall()
    if any(row["status"] in {"failed", "canceled", "blocked"} for row in rows):
        return "blocked"
    if any(row["status"] != "succeeded" for row in rows):
        return "waiting"
    if rows:
        versions = {row["slot"]: uuid5(row["id"], f"{row['attempt']}:{OUTPUTS[row['stage']][1]}") for row in rows}
        for version_id in versions.values():
            if version(connection, version_id, None) is None:
                return "blocked"
        attach_inputs(connection, run_id, versions)
        return "resolved"
    return "ready"


def upstream_objective(connection, run_id):
    """Follow only the model slot, including unmaterialized predecessors in this transaction."""
    result = connection.execute("""
        WITH RECURSIVE lineage(id) AS (
            SELECT %s::uuid UNION
            SELECT i.source_run_id FROM lineage l JOIN run_task_input i ON i.run_id=l.id AND i.slot='model'
        )
        SELECT COALESCE(v.metadata->>'objective', NULLIF(r.config->>'objective','auto'),
            CASE WHEN r.stage='prepare-model' THEN
                CASE WHEN r.config->>'architecture'='bert_mlm' THEN 'masked_lm' ELSE 'causal_lm' END
                WHEN r.stage IN ('grpo','sft') THEN 'causal_lm'
                WHEN r.config ? 'mlm_probability' THEN 'masked_lm' END) AS goal
        FROM lineage l JOIN run r ON r.id=l.id
        LEFT JOIN run_asset_input a ON a.run_id=l.id AND a.slot='model'
        LEFT JOIN asset_version v ON v.id=a.version_id
        """, (run_id,)).fetchall()
    return next((row["goal"] for row in result if row["goal"]), None)


def worker_inputs(connection, run_id):
    return {slot: {"id": str(item["id"]), "format": item["format"], "path": item["storage_path"],
                   **({"objective": "masked_lm"} if item["metadata"].get("objective") == "masked_lm" else {})}
            for slot, item in task_inputs(connection, run_id, internal=True).items()}


def output_collection(run, kind):
    return run["output_asset_id"] or uuid5(run["id"], kind)


def input_snapshot(connection, run):
    inputs = {slot: str(item["id"]) for slot, item in task_inputs(connection, run["id"]).items()}
    if run["resume_checkpoint"]:
        resumed = connection.execute(
            """SELECT id FROM asset_version WHERE source_run_id = %s AND format = 'checkpoint' AND storage_path = %s""",
            (run["id"], run["resume_checkpoint"]),
        ).fetchone()
        if not resumed:
            raise ValueError("Resume checkpoint is not registered for this task")
        inputs["resume"] = str(resumed["id"])
    return inputs


def register_result(connection, run, result):
    kind, format, key = OUTPUTS[run["stage"]]
    if key not in result:
        return
    metadata = {field: result[field] for field in ("counts", "source_sha256", "source_storage", "parameters", "architecture",
                                                  "training_method", "trainable_parameters", "objective", "context_length",
                                                  "fields", "metric", "primary_metric",
                                                  "metrics", "source")
                if field in result and (field != "metrics" or format == "report")}
    metadata["input_versions"] = input_snapshot(connection, run)
    add_version(connection, asset_id=output_collection(run, kind),
                version_id=uuid5(run["id"], f"{run['attempt']}:{format}"), owner_id=run["owner_id"], kind=kind,
                name=f"{run['stage']} · {str(run['id'])[:8]}", format=format, path=result[key],
                run_id=run["id"], attempt=run["attempt"], metadata=metadata)


def register_checkpoints(connection, root, run):
    if run["stage"] not in TRAINING_STAGES:
        return
    directory = run_directory(root, run["id"], run["attempt"])
    checkpoints = directory / "published-checkpoints"
    paths = list(checkpoints.glob("checkpoint-*"))
    if not paths:
        return
    seen = {row["step"] for row in connection.execute(
        "SELECT step FROM asset_version WHERE source_run_id = %s AND source_attempt = %s AND format = 'checkpoint'",
        (run["id"], run["attempt"]),
    ).fetchall()}
    inputs = input_snapshot(connection, run)
    ordered = sorted((path for path in paths if path.name.removeprefix("checkpoint-").isdigit()),
                     key=lambda item: int(item.name.removeprefix("checkpoint-")))
    for path in ordered:
        step = int(path.name.removeprefix("checkpoint-"))
        if step in seen:
            continue
        commit = checkpoint_manifest(path, run["config"].get("workers", 1))
        if commit is None:
            continue
        add_version(connection, asset_id=output_collection(run, "model"),
                    version_id=uuid5(run["id"], f"{run['attempt']}:checkpoint:{step}"), owner_id=run["owner_id"],
                    kind="model", name=f"{run['stage']} · {str(run['id'])[:8]}", format="checkpoint",
                    path=path.relative_to(root).as_posix(), run_id=run["id"], attempt=run["attempt"], step=step,
                    metadata={"input_versions": inputs, "training_method": commit["training_method"],
                              "objective": commit["objective"]})
        seen.add(step)
