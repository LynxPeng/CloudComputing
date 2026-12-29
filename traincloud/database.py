"""Durable experiment and task records shared by the API and controller."""

from graphlib import TopologicalSorter
from pathlib import Path
from uuid import UUID, uuid4

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from traincloud import catalog, tenancy


def virtual_output(row, version_id=None):
    return {"task_id": row["id"], "format": catalog.OUTPUTS[row["stage"]][1], "version_id": version_id}


def task_graph(connection, experiment_id, *, validate=False):
    """Group by dependency depth for display. No execution barrier between layers."""
    from traincloud.masked_lm import check_objective

    rows = connection.execute("""
        SELECT r.*,
          (SELECT v.metadata->>'objective' FROM run_asset_input i JOIN asset_version v ON v.id=i.version_id
           WHERE i.run_id=r.id AND i.slot='model') AS model_objective,
          COALESCE((SELECT jsonb_object_agg(slot, source_run_id) FROM run_task_input WHERE run_id=r.id), '{}') AS input_tasks,
          (SELECT v.id FROM asset_version v WHERE v.source_run_id=r.id AND v.source_attempt=r.attempt
             AND v.format <> 'checkpoint' AND r.status='succeeded' AND NOT (v.metadata ? 'promoted_from_version_id')
             LIMIT 1) AS version_id
        FROM run r WHERE pipeline_id=%s ORDER BY position""", (experiment_id,)).fetchall()
    by_id = {str(row["id"]): row for row in rows}
    graph = TopologicalSorter()
    for key, row in by_id.items():
        row["experiment_id"] = row.pop("pipeline_id")
        row["virtual_output"] = virtual_output(row, row.pop("version_id"))
        parents = set(row["input_tasks"].values())
        if not parents <= by_id.keys():
            raise ValueError("依赖必须来自同一队列")
        graph.add(key, *parents)
    graph.prepare()
    goals = {}
    layer = 0
    while graph.is_active():
        ready = graph.get_ready()
        for key in ready:
            row = by_id[key]
            row["layer"] = layer
            model = row.pop("model_objective") or goals.get(row["input_tasks"].get("model"))
            if validate:
                for slot in ("model", "baseline"):
                    source = row["input_tasks"].get(slot)
                    if source:
                        check_objective(goals[source], row["stage"], row["config"])
            config = row["config"]
            if row["stage"] == "prepare-model":
                model = "masked_lm" if config.get("architecture") == "bert_mlm" else "causal_lm"
            elif row["stage"] in {"sft", "grpo"}:
                model = "causal_lm"
            elif row["stage"] in {"pretrain", "continue-pretrain"}:
                if "mlm_probability" in config:
                    model = "masked_lm"
                elif config.get("objective", "auto") != "auto":
                    model = config["objective"]
            goals[key] = model
            if row["virtual_output"]["format"] in {"model", "model_config"}:
                row["virtual_output"]["objective"] = model
        graph.done(*ready)
        layer += 1
    return rows


class Database:
    def __init__(self, dsn: str):
        self.dsn = dsn

    def connect(self):
        return psycopg.connect(self.dsn, row_factory=dict_row, connect_timeout=5)

    def initialize(self):
        schema = Path(__file__).with_name("schema.sql").read_text(encoding="utf-8")
        with self.connect() as connection:
            connection.execute("SELECT pg_advisory_xact_lock(804196342)")
            connection.execute(schema)
            connection.execute(Path(__file__).with_name("stream.sql").read_text(encoding="utf-8"))
            connection.execute(Path(__file__).with_name("operations.sql").read_text(encoding="utf-8"))

    def register_asset(self, kind: str, version_id: UUID, owner_id: UUID, path: str, name: str | None, metadata: dict,
                       collection_id: UUID | None = None):
        with self.connect() as connection:
            catalog.register_upload(connection, kind, version_id, owner_id, path, name, metadata, collection_id)

    def create_experiment_row(self, connection, name: str, owner_id: UUID):
        return connection.execute(
            "INSERT INTO pipeline (id, name, owner_id) VALUES (%s, %s, %s) RETURNING *",
            (uuid4(), name, owner_id),
        ).fetchone()

    def lock_experiment(self, connection, experiment_id, owner_id=None, *, skip_locked=False):
        if experiment_id is None:
            return None
        lock = " FOR UPDATE SKIP LOCKED" if skip_locked else " FOR UPDATE"
        return connection.execute(
            "SELECT * FROM pipeline WHERE id = %s AND (%s::uuid IS NULL OR owner_id = %s)" + lock,
            (experiment_id, owner_id, owner_id),
        ).fetchone()

    def insert_task(self, connection, *, experiment_id, owner_id, stage, config, inputs, upstream, output_asset_id,
                    resources, replace=None):
        state = "draft" if experiment_id else "waiting"
        if experiment_id:
            connection.execute("UPDATE pipeline SET revision=revision+1 WHERE id=%s", (experiment_id,))
        values = (Jsonb(config), output_asset_id, Jsonb(resources))
        if replace:
            run_id, position = replace["id"], replace["position"]
            self.detach_inputs(connection, run_id)
            connection.execute("""UPDATE run SET config=%s, output_asset_id=%s, resources=%s, updated_at=now()
                                  WHERE id=%s""", (*values, run_id))
        else:
            run_id = uuid4()
            position = connection.execute(
                "SELECT COALESCE(MAX(position), -1) + 1 AS next FROM run WHERE pipeline_id = %s",
                (experiment_id,),
            ).fetchone()["next"] if experiment_id else 0
            connection.execute(
                """INSERT INTO run (id, pipeline_id, position, stage, owner_id, status, config, output_asset_id, resources)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                (run_id, experiment_id, position, stage, owner_id, state, *values),
            )
        catalog.attach_inputs(connection, run_id, inputs)
        with connection.cursor() as cursor:
            cursor.executemany(
                "INSERT INTO run_task_input (run_id, slot, source_run_id) VALUES (%s, %s, %s)",
                [(run_id, slot, source_id) for slot, source_id in upstream.items()],
            )
        row = {"id": run_id, "experiment_id": experiment_id, "position": position, "stage": stage, "status": state}
        row["virtual_output"] = virtual_output(row)
        row["input_tasks"] = upstream
        return row

    @staticmethod
    def detach_inputs(connection, run_id):
        connection.execute("DELETE FROM run_task_input WHERE run_id=%s", (run_id,))
        connection.execute("DELETE FROM run_asset_input WHERE run_id=%s", (run_id,))

    def list_experiments(self, owner_id: UUID | None, limit=100, offset=0):
        with self.connect() as connection:
            return connection.execute(
                """SELECT p.*, count(r.id) AS task_count,
                          count(r.id) FILTER (WHERE r.status = 'succeeded') AS succeeded_count
                   FROM pipeline AS p LEFT JOIN run AS r ON r.pipeline_id = p.id
                   WHERE (%s::uuid IS NULL OR p.owner_id = %s)
                   GROUP BY p.id ORDER BY p.created_at DESC, p.id DESC LIMIT %s OFFSET %s""",
                (owner_id, owner_id, limit, offset),
            ).fetchall()

    def experiment(self, experiment_id: UUID, owner_id: UUID | None):
        with self.connect() as connection:
            connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            exp = connection.execute(
                "SELECT * FROM pipeline WHERE id = %s AND (%s::uuid IS NULL OR owner_id = %s)",
                (experiment_id, owner_id, owner_id),
            ).fetchone()
            if exp is None:
                return None
            exp["tasks"] = task_graph(connection, experiment_id)
            return exp

    def run(self, run_id: UUID, owner_id: UUID | None):
        with self.connect() as connection:
            return self._scoped_run(connection, run_id, owner_id)

    @staticmethod
    def _scoped_run(connection, run_id, owner_id, *, lock=False):
        query = "SELECT r.* FROM run AS r WHERE r.id = %s AND (%s::uuid IS NULL OR r.owner_id = %s)"
        if lock:
            query += " FOR UPDATE OF r"
        return connection.execute(query, (run_id, owner_id, owner_id)).fetchone()

    def request_cancel(self, run_id: UUID, owner_id: UUID | None):
        with self.connect() as connection:
            row = self._scoped_run(connection, run_id, owner_id, lock=True)
            if row is None:
                return None
            state = row["status"]
            if state in {"waiting", "submitted", "pending", "running"}:
                connection.execute(
                    "UPDATE run SET status = 'canceling', updated_at = now() WHERE id = %s", (run_id,)
                )
                state = "canceling"
            return state

    def retry(self, run_id: UUID, owner_id: UUID, resume: bool):
        with self.connect() as connection:
            candidate = self._scoped_run(connection, run_id, owner_id)
            if candidate is None:
                return None
            queue = self.lock_experiment(connection, candidate["pipeline_id"])
            run = self._scoped_run(connection, run_id, owner_id, lock=True)
            if run is None:
                return None
            if run["status"] not in {"failed", "canceled"}:
                raise ValueError("Only failed or canceled tasks can be restarted")
            if run["attempt"] >= 999999:
                raise ValueError("This task has reached the supported attempt count")
            tenancy.settle(connection, run_id, run["status"])
            checkpoint = None
            if resume:
                published = connection.execute(
                    """SELECT storage_path FROM asset_version WHERE source_run_id = %s AND format = 'checkpoint'
                       ORDER BY source_attempt DESC, step DESC LIMIT 1""", (run_id,),
                ).fetchone()
                if not published:
                    raise ValueError("No registered checkpoint is available. Choose a fresh retry.")
                checkpoint = published["storage_path"]
            connection.execute(
                """INSERT INTO run_attempt (run_id, attempt, status, job_uid, message, result, resume_checkpoint)
                   SELECT id, attempt, status, job_uid, message, result, resume_checkpoint FROM run WHERE id = %s
                   ON CONFLICT (run_id, attempt) DO NOTHING""", (run_id,),
            )
            connection.execute(
                """UPDATE run SET status = 'waiting', attempt = attempt + 1, job_uid = NULL,
                   result = NULL, message = NULL, resume_checkpoint = %s, updated_at = now() WHERE id = %s""",
                (checkpoint, run_id),
            )
            if queue:
                connection.execute("""
                    WITH RECURSIVE affected(id) AS (
                        SELECT %s::uuid UNION
                        SELECT i.run_id FROM affected a JOIN run_task_input i ON i.source_run_id=a.id
                    ), unavailable(id) AS (
                        SELECT id FROM run WHERE pipeline_id=%s AND status IN ('failed','canceled') UNION
                        SELECT i.run_id FROM unavailable u JOIN run_task_input i ON i.source_run_id=u.id
                    )
                    UPDATE run SET status='waiting', message=NULL, updated_at=now()
                    WHERE status='blocked' AND id IN (SELECT id FROM affected EXCEPT SELECT id FROM unavailable)
                    """, (run_id, queue["id"]))
            return run["attempt"] + 1
