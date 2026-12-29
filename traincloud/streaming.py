"""Incremental, durable capture. Never wait for Kafka on a training or scheduling path."""
import codecs
import json
import logging
import time
from pathlib import Path

from psycopg.types.json import Jsonb

from traincloud.artifacts import run_directory
from traincloud.metric_series import finite_record

CHUNK = 32768
MAX_RECORD = 128 * 1024
ACTIVE = {"waiting", "pending", "submitted", "running", "canceling"}


def tail(path: Path, pos, final, *, metrics=False):
    """Return consumed bytes, complete records and whether EOF was reached."""
    try:
        f = path.open("rb")
    except FileNotFoundError:
        return pos, [], True
    events = []
    with f:
        f.seek(pos)
        if not metrics:
            chunk = f.read(CHUNK)
            eof = len(chunk) < CHUNK
            text, n = codecs.utf_8_decode(chunk, "replace", final and eof)
            if text:
                events.append(("log", {"offset": pos, "text": text.replace("\x00", "")}))
            return pos + n, events, eof
        while f.tell() - pos < CHUNK:
            start = f.tell()
            line = f.readline(MAX_RECORD + 1)
            if not line:
                return start, events, True
            if len(line) > MAX_RECORD:
                events.append(("diagnostic", {"offset": start, "reason": "oversized_metric"}))
                continue
            if not line.endswith(b"\n") and not final:
                return start, events, False
            try:
                row = json.loads(line)
                if not isinstance(row, dict) or not line.endswith(b"\n"):
                    raise ValueError
                clean = finite_record(row)
                encoded = json.dumps(clean, allow_nan=False)
                if "\\u0000" in encoded:
                    raise ValueError
                events.append(("metric", clean))
            except ValueError:
                events.append(("diagnostic", {"offset": start, "reason": "invalid_metric"}))
        return f.tell(), events, False


def usage(conn, key):
    return conn.execute("""
        SELECT u.cpu_cores,u.memory_mib,u.disk_mib,u.gpu_slots,u.workers,u.rates,
               u.settled_at IS NOT NULL AS settled, u.credits, u.outcome,
               CASE WHEN u.settled_at IS NOT NULL THEN u.seconds
                    WHEN u.started_at IS NULL THEN 0
                    WHEN u.workers=1 THEN greatest(0,extract(epoch FROM coalesce(u.ended_at,now())-u.started_at))
                    ELSE (SELECT sum(greatest(0,extract(epoch FROM coalesce(w.ended_at,now())-w.started_at)))
                               / u.workers FROM worker_interval w
                          WHERE w.run_id=u.run_id AND w.attempt=u.attempt) END AS seconds
          FROM training_usage u WHERE u.run_id=%s AND u.attempt=%s""", key).fetchone()


def collect(conn, root, row):
    key = row["run_id"], row["attempt"]
    directory = run_directory(root, *key)
    final = row["current_attempt"] > row["attempt"] or row["status"] not in ACTIVE
    # Read NFS before locking. Competing collectors compare the durable offsets.
    mp, events, drained = tail(directory / "metrics.jsonl", row["metric_pos"], final, metrics=True)
    lp, chunks, eof = tail(directory / "worker.log", row["log_pos"], final)
    events.extend(chunks)
    locked = conn.execute("""
        SELECT * FROM stream_cursor WHERE run_id=%s AND attempt=%s
        AND sampled_at IS NOT DISTINCT FROM %s AND NOT done FOR UPDATE SKIP LOCKED""",
        (*key, row["sampled_at"])).fetchone()
    if not locked:
        return
    u = usage(conn, key)
    done = final and drained and eof and (not u or u["settled"])
    if u and (done or not u["settled"]):
        for name in ("credits", "seconds"):
            if u[name] is not None:
                u[name] = float(u[name])
        events.append(("usage", u))
    if done:
        events.append(("end", {"status": (u or {}).get("outcome") or row["status"]}))
    if events:
        with conn.cursor() as cur:
            cur.executemany("INSERT INTO stream_outbox(run_id,attempt,kind,payload) VALUES(%s,%s,%s,%s)",
                            [(*key, kind, Jsonb(payload)) for kind, payload in events])
    conn.execute("""UPDATE stream_cursor SET metric_pos=%s,log_pos=%s,sampled_at=clock_timestamp(),done=%s
                    WHERE run_id=%s AND attempt=%s""", (mp, lp, done, *key))


def capture(database, root):
    with database.connect() as conn:
        conn.autocommit = True
        rows = conn.execute("""
            SELECT c.*,r.status,r.attempt AS current_attempt FROM stream_cursor c JOIN run r ON r.id=c.run_id
            WHERE NOT done AND r.status <> 'draft' ORDER BY sampled_at NULLS FIRST LIMIT 64""").fetchall()
        for row in rows:
            try:
                with conn.transaction():
                    collect(conn, root, row)
            except Exception:
                logging.exception("Capture failed for %s attempt %s", row["run_id"], row["attempt"])


def monitor(database, root):
    while True:
        try:
            capture(database, root)
        except Exception:
            logging.exception("Stream capture unavailable")
        time.sleep(1)
