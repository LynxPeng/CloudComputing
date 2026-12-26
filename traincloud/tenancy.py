"""Personal-tenant admission and immutable per-attempt training charges."""

from decimal import Decimal, ROUND_HALF_UP
from typing import Annotated

from psycopg.types.json import Jsonb
from pydantic import BaseModel, ConfigDict, Field

from traincloud.jobs import TaskResources


Limit = Annotated[int, Field(ge=1, le=2147483647)]
Rate = Annotated[int, Field(ge=0, le=1000000)]


class Rates(BaseModel):
    """Simulation credits per core, GiB or GPU allocation per hour."""
    model_config = ConfigDict(extra="forbid", strict=True)
    cpu: Rate = 100
    memory: Rate = 10
    disk: Rate = 1
    gpu: Rate = 1000


class TenantPolicy(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    max_tasks: Limit = 4
    cpu_cores: Limit = 8
    memory_mib: Limit = 16384
    disk_mib: Limit = 32768
    gpu_slots: int = Field(default=4, ge=0, le=2147483647)
    rates: Rates = Field(default_factory=Rates)


def allocations(resources: TaskResources, workers=1):
    return dict(max_tasks=1, cpu_cores=resources.cpu_cores * workers, memory_mib=resources.memory_mib * workers,
                disk_mib=resources.disk_mib * workers, gpu_slots=int(bool(resources.gpu_resource)) * workers)


def occupied(conn, owner):
    return conn.execute(
        """SELECT count(*) AS max_tasks, coalesce(sum(cpu_cores),0) AS cpu_cores,
                  coalesce(sum(memory_mib),0) AS memory_mib, coalesce(sum(disk_mib),0) AS disk_mib,
                  coalesce(sum(gpu_slots),0) AS gpu_slots
           FROM training_usage WHERE owner_id=%s AND settled_at IS NULL""", (owner,),
    ).fetchone()


def overflow(policy, requested, used=None):
    names = {"max_tasks": "并发任务数", "cpu_cores": "CPU", "memory_mib": "内存",
             "disk_mib": "临时磁盘", "gpu_slots": "GPU 额度"}
    return next((names[key] for key, value in requested.items()
                 if value + (used or {}).get(key, 0) > getattr(policy, key)), None)


def reserve(conn, run, resources):
    """Caller holds the run lock. Serialize all admissions for one tenant."""
    owner = run["owner_id"]
    account = conn.execute(
        "SELECT enabled, tenant_policy FROM app_account WHERE id=%s FOR NO KEY UPDATE", (owner,),
    ).fetchone()
    if not account["enabled"]:
        return "账号已停用，等待管理员恢复"
    policy = TenantPolicy.model_validate(account["tenant_policy"])
    workers = run["config"].get("workers", 1)
    requested = allocations(resources, workers)
    reason = overflow(policy, requested, occupied(conn, owner))
    if reason:
        return f"等待租户配额释放或调整（{reason}）"
    conn.execute(
        """INSERT INTO training_usage (run_id, attempt, owner_id, cpu_cores, memory_mib,
                                      disk_mib, gpu_slots, rates, workers)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
        (run["id"], run["attempt"], owner, requested["cpu_cores"], requested["memory_mib"],
         requested["disk_mib"], requested["gpu_slots"], Jsonb(policy.rates.model_dump()), workers),
    )
    return None


def observe(conn, run, pods, uid, *, cancel=False):
    """Use worker timestamps, never Job creation, Pod scheduling or polling duration."""
    for pod in pods:
        if not any(ref.uid == uid and ref.controller for ref in pod.metadata.owner_references or []):
            continue
        for container in pod.status.container_statuses or []:
            if container.name != "worker" or not container.state:
                continue
            state = container.state.terminated or container.state.running
            if not state or not state.started_at or state.started_at.year < 1970:
                continue
            end = getattr(state, "finished_at", None)
            if run["config"].get("workers", 1) > 1:
                conn.execute(
                    """INSERT INTO worker_interval VALUES (%s,%s,%s,%s,coalesce(%s,CASE WHEN %s THEN clock_timestamp() END))
                       ON CONFLICT (run_id,attempt,pod_uid) DO UPDATE
                       SET ended_at=coalesce(worker_interval.ended_at,excluded.ended_at)""",
                    (run["id"], run["attempt"], pod.metadata.uid, state.started_at, end, cancel),
                )
                conn.execute(
                    """UPDATE training_usage SET started_at=least(started_at,%s)
                       WHERE run_id=%s AND attempt=%s AND settled_at IS NULL""",
                    (state.started_at, run["id"], run["attempt"]),
                )
                continue
            conn.execute(
                """UPDATE training_usage SET started_at=coalesce(started_at,%s),
                   ended_at=coalesce(ended_at,%s,CASE WHEN %s THEN clock_timestamp() END)
                   WHERE run_id=%s AND attempt=%s AND settled_at IS NULL""",
                (state.started_at, end, cancel, run["id"], run["attempt"]),
            )
            return


def settle(conn, run_id, outcome):
    row = conn.execute(
        """SELECT u.*, extract(epoch FROM ended_at-started_at) AS elapsed
           FROM training_usage u JOIN run r ON r.id=u.run_id AND r.attempt=u.attempt
           WHERE u.run_id=%s AND settled_at IS NULL FOR UPDATE OF u""", (run_id,),
    ).fetchone()
    if row is None:
        return
    seconds = row["elapsed"]
    if row["workers"] > 1:
        # Resource columns hold the whole reservation. Equivalent seconds times
        # that reservation equals the sum of actual per-container consumption.
        intervals = conn.execute(
            """SELECT CASE WHEN bool_and(ended_at IS NOT NULL AND ended_at >= started_at)
                            AND count(*) >= %s THEN sum(extract(epoch FROM ended_at-started_at)) / %s END AS seconds,
                      max(ended_at) AS last_end
               FROM worker_interval WHERE run_id=%s AND attempt=%s""",
            (row["workers"] if outcome == "succeeded" else 1, row["workers"], run_id, row["attempt"]),
        ).fetchone()
        seconds = intervals["seconds"]
        row["ended_at"] = intervals["last_end"]
    credits = None
    if seconds is not None and seconds >= 0:
        rates = row["rates"]
        hourly = (row["cpu_cores"] * rates["cpu"] + row["gpu_slots"] * rates["gpu"]
                  + Decimal(row["memory_mib"] * rates["memory"] + row["disk_mib"] * rates["disk"]) / 1024)
        credits = (hourly * seconds / 3600).quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)
    else:
        seconds = None  # No reliable execution interval. Never charge estimated wall time.
    conn.execute(
        """UPDATE training_usage SET settled_at=clock_timestamp(), outcome=%s, seconds=%s, credits=%s, ended_at=%s
           WHERE run_id=%s AND attempt=%s AND settled_at IS NULL""",
        (outcome, seconds, credits, row["ended_at"], run_id, row["attempt"]),
    )
