"""Administrator-only, typed component controls and a durable audit trail."""
from typing import Literal
from uuid import UUID

import psycopg
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from traincloud.auth_api import Admin
from traincloud.infrastructure import cluster_snapshot

router = APIRouter(prefix="/api/admin/components")
COMPONENTS = {
    "redis": ("Redis", "traincloud-redis", ("cache-",), 3),
    "hdfs": ("HDFS", "traincloud-hdfs", ("nn-", "dn-", "jn-", "zk-"), 10),
    "kafka": ("Kafka", "traincloud-stream", ("kafka-",), 1),
    "flink": ("Flink", "traincloud-stream", ("live-",), 1),
    "kueue": ("Kueue", "kueue-system", ("kueue-controller-manager-",), 1),
    "postgres": ("PostgreSQL", "traincloud", ("traincloud-postgres-",), 1),
}
ALLOWED = {
    "redis": {"snapshot", "failover"}, "hdfs": {"failover"}, "kafka": {"pause", "resume"},
    "flink": {"checkpoint"}, "kueue": {"hold", "resume"}, "postgres": {"analyze"},
}


class ComponentCommand(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    request_id: UUID
    component: Literal["redis", "hdfs", "kafka", "flink", "kueue", "postgres"]
    action: Literal["inspect", "snapshot", "failover", "pause", "resume", "hold", "checkpoint", "analyze"]
    expected: str = Field(max_length=128)
    confirmation: str = Field(max_length=32)
    reason: str = Field(min_length=2, max_length=160)


def expire(conn):
    # Never repeat a side effect after a worker crash.
    conn.execute("""UPDATE ops_request SET state='failed', result='未能及时领取，操作已取消',finished_at=now()
                    WHERE state='queued' AND created_at < now()-interval '45 seconds'""")
    conn.execute("""UPDATE ops_request SET state='unknown', result='执行超时，请重新核对组件状态',finished_at=now()
                    WHERE state='running' AND created_at < now()-interval '180 seconds'""")


def postgres(conn):
    return conn.execute("""SELECT pg_database_size(current_database()) AS bytes,
        (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()) AS connections,
        current_setting('max_connections')::int AS maximum,
        current_setting('server_version_num')::int/10000 AS version,
        pg_is_in_recovery() AS standby""").fetchone()


def read_components(conn, snapshot):
    readings = {row["component"]: row for row in conn.execute("""
        SELECT *,extract(epoch FROM clock_timestamp()-sampled_at) AS age FROM ops_reading""")}
    busy = conn.execute("SELECT active FROM ops_busy").fetchone()["active"]
    now = conn.execute("SELECT clock_timestamp() AS t").fetchone()["t"]
    gate = conn.execute("SELECT paused_until FROM stream_gate WHERE paused_until>now()").fetchone()
    counts = conn.execute("""SELECT (SELECT count(*) FROM stream_outbox WHERE NOT published) AS pending,
        (SELECT count(*) FROM stream_outbox o WHERE published AND NOT EXISTS
            (SELECT FROM stream_result s WHERE s.id=o.id)) AS processing""").fetchone()
    result = []
    for name, (label, namespace, prefixes, required) in COMPONENTS.items():
        pods = [p for p in snapshot.get("pods", []) if p["namespace"] == namespace and p["name"].startswith(prefixes)]
        ready = sum(p["phase"] == "Running" and p["ready"] == p["containers"] > 0 for p in pods)
        reading = readings.get(name)
        values = dict(reading["value"]) if reading else {}
        fresh = reading and reading["age"] < (160 if name == "kafka" else 45)
        if name == "postgres":
            values = postgres(conn)
            values.update(healthy=True, primary="database")
            fresh = True
        if name == "kafka":
            values.update(paused_until=gate["paused_until"] if gate else None, pending=counts["pending"])
        if name == "flink":
            values["processing"] = counts["processing"]
        if not fresh:
            state = "stale" if reading else "unknown"
        elif values.get("unavailable"):
            state = "unknown"
        elif not values.get("healthy") or ready < required:
            state = "warning"
        elif values.get("paused_until") or (name == "kueue" and values["primary"] == "Hold"):
            state = "paused"
        else:
            state = "ok"
        actions = []
        if name == "postgres" or (reading and fresh):
            actions.append("inspect")
        if name == "postgres" and not values["standby"]:
            actions.append("analyze")
        if state == "ok":
            if name == "redis":
                actions.append("snapshot")
            if name in ("redis", "hdfs") and not busy:
                actions.append("failover")
            if name == "kueue" and values["primary"] == "None":
                actions.append("hold")
            if name == "flink" and not values["in_progress"]:
                actions.append("checkpoint")
            if name == "kafka" and not busy:
                actions.append("pause")
        if (name == "kafka" and gate) or (name == "kueue" and fresh and values.get("primary") == "Hold"):
            actions.append("resume")
        result.append({"id": name, "label": label, "namespace": namespace, "status": state,
                       "sampled_at": reading["sampled_at"] if reading else now if name == "postgres" else None,
                       "values": values, "expected": str(values.get("primary", "")), "actions": actions,
                       "ready": ready, "required": required, "pods": pods})
    return {"items": result, "active": busy, "updated_at": now}


@router.get("")
def components(request: Request, account: Admin):
    snapshot = cluster_snapshot()
    with request.app.state.database.connect() as conn:
        expire(conn)
        data = read_components(conn, snapshot)
        data["history"] = conn.execute("""SELECT id,actor_name,component,action,reason,state,result,created_at,finished_at
            FROM ops_request ORDER BY created_at DESC LIMIT 20""").fetchall()
        return data


@router.post("/actions", status_code=202)
def submit_operation(body: ComponentCommand, request: Request, account: Admin):
    name, action = body.component, body.action
    if action != "inspect" and action not in ALLOWED[name]:
        raise HTTPException(422, "组件不支持此操作")
    if body.confirmation != COMPONENTS[name][0]:
        raise HTTPException(422, "确认的组件名称不匹配")
    snapshot = cluster_snapshot()
    with request.app.state.database.connect() as conn:
        conn.execute("SELECT pg_advisory_xact_lock(804196344)")
        expire(conn)
        prev = conn.execute("SELECT * FROM ops_request WHERE id=%s", (body.request_id,)).fetchone()
        if prev:
            if (prev["actor"], prev["component"], prev["action"], prev["expected"], prev["reason"]) != (
                    account.id, name, action, body.expected, body.reason):
                raise HTTPException(409, "请求编号已被使用")
            return {"id": body.request_id, "state": prev["state"]}
        if conn.execute("SELECT 1 FROM ops_request WHERE state IN ('queued','running')").fetchone():
            raise HTTPException(409, "已有操作正在执行，请稍后刷新")
        item = next(i for i in read_components(conn, snapshot)["items"] if i["id"] == name)
        if action not in item["actions"] or body.expected != item["expected"]:
            raise HTTPException(409, "组件状态已变化或不满足条件，请刷新后再试")
        conn.execute("""INSERT INTO ops_request(id,actor,actor_name,component,action,expected,reason,state)
                        VALUES (%s,%s,%s,%s,%s,%s,%s,'queued')""",
                     (body.request_id, account.id, account.username, name, action, body.expected, body.reason))
        result = None
        state = "succeeded"
        if name == "postgres":
            if action == "analyze":
                try:
                    with conn.transaction():
                        conn.execute("SET LOCAL lock_timeout='2s'")
                        conn.execute("SET LOCAL statement_timeout='15s'")
                        conn.execute("ANALYZE run, training_usage, stream_outbox")
                    result = "任务、用量和发件箱统计已更新"
                except psycopg.Error:
                    state, result = "failed", "统计更新未完成，请检查数据库负载和权限"
            else:
                result = "数据库连接正常"
        elif name == "kafka" and action in ("pause", "resume"):
            if action == "pause":
                conn.execute("""INSERT INTO stream_gate VALUES (true,now()+interval '5 minutes')
                                ON CONFLICT(id) DO UPDATE SET paused_until=excluded.paused_until""")
                result = "投递暂停 5 分钟，新事件保留在发件箱"
            else:
                conn.execute("DELETE FROM stream_gate")
                result = "已恢复事件投递"
        if result:
            conn.execute("UPDATE ops_request SET state=%s,finished_at=clock_timestamp(),result=%s WHERE id=%s",
                         (state, result, body.request_id))
        return {"id": body.request_id, "state": state if result else "queued"}
