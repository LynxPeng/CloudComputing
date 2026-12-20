"""Durable experiment and task records shared by the API and controller."""

from pathlib import Path
from uuid import UUID, uuid4

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from traincloud import catalog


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

    def submit(self, name: str, stages: list[tuple[str, dict]], owner_id: UUID,
               *, profiles: dict[str, dict] | None = None) -> UUID:
        pipeline_id = uuid4()
        with self.connect() as connection:
            connection.execute("INSERT INTO pipeline (id, name, owner_id) VALUES (%s, %s, %s)",
                               (pipeline_id, name, owner_id))
            with connection.cursor() as cursor:
                cursor.executemany(
                    """INSERT INTO run (id, pipeline_id, position, stage, config, owner_id, publish_checkpoints,
                                        container_profile) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)""",
                    [(uuid4(), pipeline_id, index, stage, Jsonb(config), owner_id, stage in catalog.TRAINING_STAGES,
                      Jsonb(profiles[stage]) if profiles is not None else None)
                     for index, (stage, config) in enumerate(stages)],
                )
        return pipeline_id

    def register_asset(self, kind: str, asset_id: UUID, owner_id: UUID, path: str, name: str | None, metadata: dict,
                       collection_id: UUID | None = None):
        with self.connect() as connection:
            connection.execute("INSERT INTO uploaded_asset (kind, id, owner_id) VALUES (%s, %s, %s)",
                               (kind, asset_id, owner_id))
            catalog.register_upload(connection, kind, asset_id, owner_id, path, name, metadata, collection_id)

    def create_experiment(self, name, owner_id):
        with self.connect() as connection:
            return connection.execute(
                "INSERT INTO pipeline (id, name, owner_id, mode) VALUES (%s, %s, %s, 'queue') RETURNING *",
                (uuid4(), name, owner_id),
            ).fetchone()

    def lock_queue(self, connection, experiment_id, owner_id=None, *, skip_locked=False):
        lock = " FOR UPDATE SKIP LOCKED" if skip_locked else " FOR UPDATE"
        return connection.execute(
            "SELECT * FROM pipeline WHERE id = %s AND mode = 'queue' AND (%s::uuid IS NULL OR owner_id = %s)" + lock,
            (experiment_id, owner_id, owner_id),
        ).fetchone()

    def insert_task(self, connection, *, experiment_id, owner_id, stage, config, inputs, upstream, output_asset_id,
                    container_profile=None):
        position = 0
        if experiment_id is not None:
            position = connection.execute("SELECT COALESCE(MAX(position), -1) + 1 AS next FROM run WHERE pipeline_id = %s",
                                          (experiment_id,)).fetchone()["next"]
        run_id = uuid4()
        connection.execute(
            """INSERT INTO run (id, pipeline_id, position, stage, config, owner_id, publish_checkpoints, output_asset_id,
                                container_profile) VALUES (%s, %s, %s, %s, %s, %s, true, %s, %s)""",
            (run_id, experiment_id, position, stage, Jsonb(config), owner_id, output_asset_id,
             Jsonb(container_profile) if container_profile is not None else None),
        )
        catalog.attach_inputs(connection, run_id, inputs)
        with connection.cursor() as cursor:
            cursor.executemany("INSERT INTO run_task_input (run_id, slot, source_run_id) VALUES (%s, %s, %s)",
                               [(run_id, slot, source_id) for slot, source_id in upstream.items()])
        return {"id": run_id, "experiment_id": experiment_id, "position": position, "status": "waiting"}

    def owns_asset(self, kind: str, asset_id: UUID, owner_id: UUID) -> bool:
        with self.connect() as connection:
            return connection.execute("SELECT 1 FROM uploaded_asset WHERE kind = %s AND id = %s AND owner_id = %s",
                                      (kind, asset_id, owner_id)).fetchone() is not None

    def list_pipelines(self, owner_id: UUID | None, mode=None, limit=100, offset=0):
        with self.connect() as connection:
            return connection.execute(
                """SELECT p.id, p.name, p.created_at, p.mode, count(r.id) AS task_count,
                          count(r.id) FILTER (WHERE r.status = 'succeeded') AS succeeded_count
                   FROM pipeline AS p LEFT JOIN run AS r ON r.pipeline_id = p.id
                   WHERE (%s::uuid IS NULL OR p.owner_id = %s) AND (%s::text IS NULL OR p.mode = %s)
                   GROUP BY p.id ORDER BY p.created_at DESC, p.id DESC LIMIT %s OFFSET %s""",
                (owner_id, owner_id, mode, mode, limit, offset),
            ).fetchall()

    def pipeline(self, pipeline_id: UUID, owner_id: UUID | None):
        with self.connect() as connection:
            pipeline = connection.execute(
                "SELECT * FROM pipeline WHERE id = %s AND (%s::uuid IS NULL OR owner_id = %s)",
                (pipeline_id, owner_id, owner_id),
            ).fetchone()
            if pipeline is None:
                return None
            pipeline["runs"] = connection.execute(
                "SELECT * FROM run WHERE pipeline_id = %s ORDER BY position", (pipeline_id,)
            ).fetchall()
            return pipeline

    def run(self, run_id: UUID, owner_id: UUID | None):
        with self.connect() as connection:
            return self._scoped_run(connection, run_id, owner_id)

    @staticmethod
    def _scoped_run(connection, run_id, owner_id, *, lock=False):
        query = """SELECT r.* FROM run AS r WHERE r.id = %s AND (%s::uuid IS NULL OR r.owner_id = %s)"""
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
            queue = self.lock_queue(connection, candidate["pipeline_id"])
            run = self._scoped_run(connection, run_id, owner_id, lock=True)
            if run is None:
                return None
            if run["status"] not in {"failed", "canceled"}:
                raise ValueError("Only failed or canceled runs can be restarted")
            if run["attempt"] >= 999999:
                raise ValueError("This run has reached the supported attempt count")
            if queue and connection.execute(
                """SELECT 1 FROM run WHERE pipeline_id = %s AND position > %s
                   AND (job_uid IS NOT NULL OR attempt > 1) LIMIT 1""",
                (run["pipeline_id"], run["position"]),
            ).fetchone():
                raise ValueError("The queue has already advanced. Add a new task to continue.")
            checkpoint = None
            if resume and run["publish_checkpoints"]:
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
