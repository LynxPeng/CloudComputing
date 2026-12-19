"""Versioned assets and lineage backed by PostgreSQL and the artifact volume."""

import json
from uuid import UUID, uuid5

from psycopg.types.json import Jsonb

from traincloud.artifacts import artifact_path, run_directory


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

PUBLIC_FIELDS = VERSION_FIELDS + """, a.name, a.kind, a.name AS asset_name, a.kind AS asset_kind,
    r.stage AS source_stage,
    CASE WHEN r.config ? 'steps' THEN jsonb_build_object('steps', r.config->'steps') END AS source_config,
    EXISTS (SELECT 1 FROM run_asset_input WHERE run_id = r.id AND slot = 'model')
    AND EXISTS (SELECT 1 FROM run_asset_input WHERE run_id = r.id AND slot = 'dataset') AS registered_inputs"""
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


def worker_inputs(connection, run_id):
    return {slot: {"id": str(item["id"]), "format": item["format"], "path": item["storage_path"]}
            for slot, item in task_inputs(connection, run_id, internal=True).items()}


def record_workflow_inputs(connection, run, upstream):
    """Pin the versions selected by the original workflow worker before it publishes snapshots."""
    if run["stage"] not in TRAINING_STAGES or not run["publish_checkpoints"]:
        return
    config = run["config"]
    locked = task_inputs(connection, run["id"])
    inputs = {}
    for slot in ("model", "dataset"):
        if slot in locked:
            continue
        formats = ["prepared_dataset"] if slot == "dataset" else ["model"]
        if slot == "model" and run["stage"] == "pretrain":
            formats.append("model_config")
        if slot == "model" and config.get("model_asset_id"):
            # This legacy field refers specifically to an uploaded model version.
            try:
                uploaded_id = UUID(str(config["model_asset_id"]))
            except ValueError:
                continue
            source = connection.execute(
                """SELECT v.id FROM asset_version v JOIN uploaded_asset u ON u.id=v.id AND u.kind='model'
                   WHERE v.id=%s AND u.owner_id=%s AND v.format='model'""",
                (uploaded_id, run["owner_id"]),
            ).fetchone()
        else:
            if f"{slot}_run_id" in config:
                try:
                    producer = UUID(str(config[f"{slot}_run_id"]))
                    attempt = int(config.get(f"{slot}_attempt", 1))
                except (ValueError, TypeError, OverflowError):
                    continue
                if not 1 <= attempt <= 999999:
                    continue
            else:
                previous = next((item for item in reversed(upstream)
                                 if OUTPUTS[item["stage"]][1] in formats and
                                 OUTPUTS[item["stage"]][2] in (item["result"] or {})), None)
                if not previous:
                    continue
                producer, attempt = previous["id"], previous["attempt"]
            source = connection.execute(
                """SELECT v.id FROM asset_version v JOIN asset a ON a.id=v.asset_id
                   WHERE v.source_run_id=%s AND v.source_attempt=%s AND a.owner_id=%s
                     AND v.format = ANY(%s) AND NOT (v.metadata ? 'promoted_from_version_id')""",
                (producer, attempt, run["owner_id"], formats),
            ).fetchone()
        if source:
            inputs[slot] = source["id"]
    if inputs:
        attach_inputs(connection, run["id"], inputs)


def output_collection(run, kind):
    return run["output_asset_id"] or uuid5(run["id"], kind)


def input_snapshot(connection, run):
    inputs = {slot: str(item["id"]) for slot, item in task_inputs(connection, run["id"]).items()}
    if run.get("resume_checkpoint"):
        resumed = connection.execute(
            """SELECT id FROM asset_version WHERE source_run_id = %s AND format = 'checkpoint' AND storage_path = %s""",
            (run["id"], run["resume_checkpoint"]),
        ).fetchone()
        if resumed:
            inputs["resume"] = str(resumed["id"])
    return inputs


def register_result(connection, run, result):
    kind, format, key = OUTPUTS[run["stage"]]
    if key not in result:
        return
    metadata = {field: result[field] for field in ("counts", "source_sha256", "parameters", "architecture", "metrics", "source")
                if field in result and (field != "metrics" or format == "report")}
    if run.get("publish_checkpoints"):
        metadata["input_versions"] = input_snapshot(connection, run)
    add_version(connection, asset_id=output_collection(run, kind),
                version_id=uuid5(run["id"], f"{run['attempt']}:{format}"), owner_id=run["owner_id"], kind=kind,
                name=f"{run['stage']} · {str(run['id'])[:8]}", format=format, path=result[key],
                run_id=run["id"], attempt=run["attempt"], metadata=metadata)


def register_checkpoints(connection, root, run, *, historical=False):
    if OUTPUTS[run["stage"]][1] != "model":
        return
    directory = run_directory(root, run["id"], run["attempt"])
    checkpoints = directory / "published-checkpoints"
    if historical:
        from traincloud.training import is_complete_checkpoint

        paths = [path for path in (directory / "checkpoints").glob("checkpoint-*") if is_complete_checkpoint(path)]
        paths.extend(checkpoints.glob("checkpoint-*"))
    else:
        paths = list(checkpoints.glob("checkpoint-*"))
    if not paths:
        return
    seen = {row["step"] for row in connection.execute(
        "SELECT step FROM asset_version WHERE source_run_id = %s AND source_attempt = %s AND format = 'checkpoint'",
        (run["id"], run["attempt"]),
    ).fetchall()}
    metadata = {"input_versions": input_snapshot(connection, run)} if run.get("publish_checkpoints") else {}
    ordered = sorted((path for path in paths if path.name.removeprefix("checkpoint-").isdigit()),
                     key=lambda item: (int(item.name.removeprefix("checkpoint-")), item.parent != checkpoints))
    for path in ordered:
        try:
            step = int(path.name.removeprefix("checkpoint-"))
            if step in seen or json.loads((path / "commit.json").read_text(encoding="utf-8"))["step"] != step:
                continue
        except (OSError, ValueError, KeyError):
            continue
        add_version(connection, asset_id=output_collection(run, "model"),
                    version_id=uuid5(run["id"], f"{run['attempt']}:checkpoint:{step}"), owner_id=run["owner_id"],
                    kind="model", name=f"{run['stage']} · {str(run['id'])[:8]}", format="checkpoint",
                    path=path.relative_to(root).as_posix(), run_id=run["id"], attempt=run["attempt"], step=step,
                    metadata=metadata)
        seen.add(step)


def backfill(db, root):
    """Register files from earlier deployments without moving stored data."""
    with db.connect() as connection:
        uploads = connection.execute(
            "SELECT u.* FROM uploaded_asset u WHERE NOT EXISTS (SELECT 1 FROM asset_version v WHERE v.id = u.id)"
        ).fetchall()
        for upload in uploads:
            asset_id = upload["id"]
            paths = ([root / "models" / str(asset_id)] if upload["kind"] == "model" else
                     [root / "uploads" / f"{asset_id}.{suffix}" for suffix in ("jsonl", "parquet")])
            path = next((item for item in paths if item.exists()), None)
            if path:
                register_upload(connection, upload["kind"], asset_id, upload["owner_id"], path.relative_to(root).as_posix())
    with db.connect() as connection:
        runs = connection.execute(
            """SELECT id, stage, owner_id, output_asset_id, attempt, status, result FROM run
               WHERE NOT publish_checkpoints AND status IN ('succeeded', 'failed', 'canceled')
               UNION ALL
               SELECT r.id, r.stage, r.owner_id, r.output_asset_id, a.attempt, a.status, a.result
               FROM run_attempt AS a JOIN run AS r ON r.id = a.run_id WHERE NOT r.publish_checkpoints
               ORDER BY id, attempt"""
        ).fetchall()
        for run in runs:
            result = run["result"] or {}
            key = OUTPUTS[run["stage"]][2]
            register_checkpoints(connection, root, run, historical=True)
            if run["status"] == "succeeded" and key in result and artifact_path(root, result[key]).exists():
                register_result(connection, run, result)
