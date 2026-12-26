"""Durable experiment and task records shared by the API and controller."""

from pathlib import Path
from uuid import UUID, uuid4

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from traincloud import catalog, tenancy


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
            "INSERT INTO pipeline (id, name, owner_id) VALUES (%s, %s, %s) RETURNING id, name, owner_id, created_at",
            (uuid4(), name, owner_id),
        ).fetchone()

    def lock_experiment(self, connection, experiment_id, owner_id=None, *, skip_locked=False):
        if experiment_id is None:
            return None
        lock = " FOR UPDATE SKIP LOCKED" if skip_locked else " FOR UPDATE"
        return connection.execute(
            "SELECT id, name, owner_id, created_at FROM pipeline WHERE id = %s AND (%s::uuid IS NULL OR owner_id = %s)" + lock,
            (experiment_id, owner_id, owner_id),
        ).fetchone()

    def insert_task(self, connection, *, experiment_id, owner_id, stage, config, inputs, upstream, output_asset_id,
                    resources=None):
        position = 0
        if experiment_id is not None:
            position = connection.execute(
                "SELECT COALESCE(MAX(position), -1) + 1 AS next FROM run WHERE pipeline_id = %s",
                (experiment_id,),
            ).fetchone()["next"]
        run_id = uuid4()
        connection.execute(
            """INSERT INTO run (id, pipeline_id, position, stage, config, owner_id, output_asset_id, resources)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s)""",
            (run_id, experiment_id, position, stage, Jsonb(config), owner_id, output_asset_id,
             Jsonb(resources) if resources is not None else None),
        )
        catalog.attach_inputs(connection, run_id, inputs)
        with connection.cursor() as cursor:
            cursor.executemany(
                "INSERT INTO run_task_input (run_id, slot, source_run_id) VALUES (%s, %s, %s)",
                [(run_id, slot, source_id) for slot, source_id in upstream.items()],
            )
        return {"id": run_id, "experiment_id": experiment_id, "position": position, "stage": stage, "status": "waiting"}

    def list_experiments(self, owner_id: UUID | None, limit=100, offset=0):
        with self.connect() as connection:
            return connection.execute(
                """SELECT p.id, p.name, p.created_at, count(r.id) AS task_count,
                          count(r.id) FILTER (WHERE r.status = 'succeeded') AS succeeded_count
                   FROM pipeline AS p LEFT JOIN run AS r ON r.pipeline_id = p.id
                   WHERE (%s::uuid IS NULL OR p.owner_id = %s)
                   GROUP BY p.id ORDER BY p.created_at DESC, p.id DESC LIMIT %s OFFSET %s""",
                (owner_id, owner_id, limit, offset),
            ).fetchall()

    def experiment(self, experiment_id: UUID, owner_id: UUID | None):
        with self.connect() as connection:
            exp = connection.execute(
                "SELECT id, name, owner_id, created_at FROM pipeline WHERE id = %s AND (%s::uuid IS NULL OR owner_id = %s)",
                (experiment_id, owner_id, owner_id),
            ).fetchone()
            if exp is None:
                return None
            rows = connection.execute(
                "SELECT * FROM run WHERE pipeline_id = %s ORDER BY position",
                (experiment_id,),
            ).fetchall()
            for row in rows:
                row["experiment_id"] = row.pop("pipeline_id")
            exp["tasks"] = rows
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

    def retry(self, run_id: UUID, owner_id: UUID | None, root: Path, resume: bool):
        from traincloud.artifacts import run_directory
        from traincloud.training import complete_checkpoint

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
            if queue and connection.execute(
                """SELECT 1 FROM run WHERE pipeline_id = %s AND position > %s
                   AND (job_uid IS NOT NULL OR attempt > 1) LIMIT 1""",
                (run["pipeline_id"], run["position"]),
            ).fetchone():
                raise ValueError("The queue has already advanced. Add a new task to continue.")
            checkpoint = None
            if resume:
                published = connection.execute(
                    """SELECT storage_path FROM asset_version WHERE source_run_id = %s AND format = 'checkpoint'
                       ORDER BY source_attempt DESC, step DESC LIMIT 1""", (run_id,),
                ).fetchone()
                if published:
                    checkpoint = published["storage_path"]
            if resume and checkpoint is None:
                for old_attempt in range(run["attempt"], 0, -1):
                    checkpoint = complete_checkpoint(run_directory(root, run_id, old_attempt) / "checkpoints")
                    if checkpoint is not None:
                        break
                if checkpoint is None:
                    raise ValueError("No complete checkpoint is available. Choose a fresh retry.")
                checkpoint = checkpoint.relative_to(root).as_posix()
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
            connection.execute(
                """UPDATE run SET status = 'waiting', message = NULL, updated_at = now()
                   WHERE pipeline_id = %s AND position > %s AND status = 'blocked'""",
                (run["pipeline_id"], run["position"]),
            )
            return run["attempt"] + 1
