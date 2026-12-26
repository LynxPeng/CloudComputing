"""Authorized replay of processed training events, with no connection held while idle."""
import asyncio
import json
import os
import time
from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

from traincloud.auth_api import SignedIn, current_account
from traincloud.metric_series import curve_bundle
from traincloud.hot_cache import cache

router = APIRouter()
LIMIT = 64
MAX_ID = 2**63 - 1


def read_batch(db, task_id, attempt, after, owner):
    key = cache.key("events", owner, task_id, attempt, after)
    cached = cache.get(key)
    if isinstance(cached, list) and cached:
        return cached, False
    with db.connect() as conn:
        # The cursor and its last events commit together. A concurrent commit between
        # the two SELECTs must not close a connection before its final batch.
        conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        rows = conn.execute("""
            SELECT o.id,o.kind,o.payload,o.emitted_at,s.analysis,s.processed_at
              FROM stream_outbox o JOIN run r ON r.id=o.run_id LEFT JOIN stream_result s ON s.id=o.id
             WHERE o.run_id=%s AND o.attempt=%s AND o.id>%s AND (%s::uuid IS NULL OR r.owner_id=%s)
             ORDER BY o.id LIMIT %s""", (task_id, attempt, after, owner, owner, LIMIT)).fetchall()
        ready = []
        for row in rows:
            if row["analysis"] is None:
                break  # Never advance the cursor past a missing Flink result.
            if row["kind"] == "metric":
                row["series"], row["invalid_metrics"] = curve_bundle([row["payload"]])
            ready.append(row)
        ended = False
        if not rows:
            cursor = conn.execute("SELECT done FROM stream_cursor WHERE run_id=%s AND attempt=%s",
                                  (task_id, attempt)).fetchone()
            ended = cursor is None or cursor["done"]
    # Never cache an empty read or an unprocessed gap. A committed prefix is immutable.
    if ready:
        cache.put(key, ready, 8)
    return ready, ended


async def events(request, task_id, attempt, account, after, once):
    yield ": connected\n\n"
    if os.getenv("STREAM_ENABLED") != "true":
        yield "event: disabled\ndata: {}\n\n"
        return
    tick = checked = time.monotonic()
    while not await request.is_disconnected():
        if time.monotonic() - checked >= 5:
            try:
                who = await run_in_threadpool(current_account, request, request.headers.get("X-TrainCloud-Portal"))
            except HTTPException:
                return
            if who.id != account.id or who.role != account.role:
                return
            checked = time.monotonic()
        rows, ended = await run_in_threadpool(read_batch, request.app.state.database, task_id, attempt,
                                               after, account.owner_scope)
        for row in rows:
            after = row["id"]
            row["attempt"] = attempt
            data = json.dumps(row, ensure_ascii=False, default=str, allow_nan=False, separators=(",", ":"))
            yield f"id: {after}\nevent: {row['kind']}\ndata: {data}\n\n"
            if row["kind"] == "end":
                return
        if ended:
            yield "event: closed\ndata: {}\n\n"
            return
        if once:
            return
        if time.monotonic() - tick >= 10:
            yield ": heartbeat\n\n"
            tick = time.monotonic()
        if len(rows) < LIMIT:
            await asyncio.sleep(0.75)


@router.get("/api/tasks/{task_id}/stream", response_class=StreamingResponse,
            responses={200: {"content": {"text/event-stream": {"schema": {"type": "string"}}}}})
def task_stream(task_id: UUID, request: Request, account: SignedIn,
                attempt: int | None = Query(None, ge=1), after: int = Query(0, ge=0, le=MAX_ID),
                once: bool = False, last_id: int | None = Header(None, alias="Last-Event-ID", ge=0, le=MAX_ID)):
    run = request.app.state.database.run(task_id, account.owner_scope)
    if run is None or (attempt is not None and attempt > run["attempt"]):
        raise HTTPException(404, "Task attempt not found")
    body = events(request, task_id, attempt or run["attempt"], account, last_id if last_id is not None else after, once)
    return StreamingResponse(body, media_type="text/event-stream",
                             headers={"Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no"})
