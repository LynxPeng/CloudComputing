"""Durable experiment and task records shared by the API and controller."""

from pathlib import Path
from uuid import UUID, uuid4

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb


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

    def submit(self, name: str, stages: list[tuple[str, dict]]) -> UUID:
        pipeline_id = uuid4()
        with self.connect() as connection:
            connection.execute("INSERT INTO pipeline (id, name) VALUES (%s, %s)", (pipeline_id, name))
            with connection.cursor() as cursor:
                cursor.executemany(
                    "INSERT INTO run (id, pipeline_id, position, stage, config) VALUES (%s, %s, %s, %s, %s)",
                    [(uuid4(), pipeline_id, index, stage, Jsonb(config))
                     for index, (stage, config) in enumerate(stages)],
                )
        return pipeline_id

    def list_pipelines(self):
        with self.connect() as connection:
            return connection.execute(
                "SELECT id, name, created_at FROM pipeline ORDER BY created_at DESC, id DESC LIMIT 100"
            ).fetchall()

    def pipeline(self, pipeline_id: UUID):
        with self.connect() as connection:
            pipeline = connection.execute("SELECT * FROM pipeline WHERE id = %s", (pipeline_id,)).fetchone()
            if pipeline is None:
                return None
            pipeline["runs"] = connection.execute(
                "SELECT * FROM run WHERE pipeline_id = %s ORDER BY position", (pipeline_id,)
            ).fetchall()
            return pipeline

    def run(self, run_id: UUID):
        with self.connect() as connection:
            return connection.execute("SELECT * FROM run WHERE id = %s", (run_id,)).fetchone()

    def request_cancel(self, run_id: UUID):
        with self.connect() as connection:
            row = connection.execute("SELECT status FROM run WHERE id = %s FOR UPDATE", (run_id,)).fetchone()
            if row is None:
                return None
            state = row["status"]
            if state in {"waiting", "submitted", "pending", "running"}:
                connection.execute(
                    "UPDATE run SET status = 'canceling', updated_at = now() WHERE id = %s", (run_id,)
                )
                state = "canceling"
            return state

    def retry(self, run_id: UUID, root: Path, resume: bool):
        from traincloud.artifacts import run_directory
        from traincloud.training import complete_checkpoint

        with self.connect() as connection:
            run = connection.execute("SELECT * FROM run WHERE id = %s FOR UPDATE", (run_id,)).fetchone()
            if run is None:
                return None
            if run["status"] not in {"failed", "canceled"}:
                raise ValueError("Only failed or canceled runs can be restarted")
            if run["attempt"] >= 999999:
                raise ValueError("This run has reached the supported attempt count")
            checkpoint = None
            if resume:
                for old_attempt in range(run["attempt"], 0, -1):
                    checkpoint = complete_checkpoint(run_directory(root, run_id, old_attempt) / "checkpoints")
                    if checkpoint is not None:
                        break
                if checkpoint is None:
                    raise ValueError("No complete checkpoint is available. Choose a fresh retry.")
                checkpoint = checkpoint.relative_to(root).as_posix()
            connection.execute(
                """INSERT INTO run_attempt (run_id, attempt, status, job_uid, message, result)
                   SELECT id, attempt, status, job_uid, message, result FROM run WHERE id = %s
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
