"""Tenant administration and training usage queries."""

from datetime import datetime
from decimal import Decimal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict

from traincloud.auth_api import Admin, SignedIn
from traincloud.tenancy import Rates, TenantPolicy, occupied


router = APIRouter(prefix="/api")


class TenantUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    enabled: bool
    policy: TenantPolicy


class UsageItem(BaseModel):
    run_id: UUID
    attempt: int
    stage: str
    status: str
    reserved_at: datetime
    started_at: datetime | None
    ended_at: datetime | None
    settled_at: datetime | None
    seconds: Decimal | None
    credits: Decimal | None
    rates: Rates
    cpu_cores: int
    memory_mib: int
    disk_mib: int
    gpu_slots: int


class Allocation(BaseModel):
    max_tasks: int
    cpu_cores: int
    memory_mib: int
    disk_mib: int
    gpu_slots: int


class TenantBill(BaseModel):
    id: UUID
    username: str
    enabled: bool
    policy: TenantPolicy
    occupied: Allocation
    total: int
    credits: Decimal
    cpu_hours: Decimal
    memory_gib_hours: Decimal
    disk_gib_hours: Decimal
    gpu_slot_hours: Decimal
    items: list[UsageItem]


@router.get("/billing", summary="查询个人租户配额与训练账单")
def billing(request: Request, account: SignedIn, tenant_id: UUID | None = None,
            offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=100)) -> TenantBill:
    owner = tenant_id or account.id
    if owner != account.id and account.role != "admin":
        raise HTTPException(403, "只能查询本人的训练账单")
    with request.app.state.database.connect() as conn:
        conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        tenant = conn.execute(
            "SELECT id, username, enabled, tenant_policy AS policy FROM app_account WHERE id=%s", (owner,),
        ).fetchone()
        if tenant is None:
            raise HTTPException(404, "租户不存在")
        totals = conn.execute(
            """SELECT count(*) AS total, coalesce(sum(credits),0) AS credits,
                      round(coalesce(sum(seconds*cpu_cores),0)/3600,6) AS cpu_hours,
                      round(coalesce(sum(seconds*memory_mib),0)/3686400,6) AS memory_gib_hours,
                      round(coalesce(sum(seconds*disk_mib),0)/3686400,6) AS disk_gib_hours,
                      round(coalesce(sum(seconds*gpu_slots),0)/3600,6) AS gpu_slot_hours
               FROM training_usage WHERE owner_id=%s""", (owner,),
        ).fetchone()
        items = conn.execute(
            """SELECT u.*, r.stage, coalesce(u.outcome,r.status) AS status
               FROM training_usage u JOIN run r ON r.id=u.run_id
               WHERE u.owner_id=%s ORDER BY reserved_at DESC, run_id DESC LIMIT %s OFFSET %s""",
            (owner, limit, offset),
        ).fetchall()
        return TenantBill(**tenant, **totals, occupied=occupied(conn, owner), items=items)


@router.put("/admin/tenants/{tenant_id}", status_code=204, summary="设置租户登录权限、并发配额和模拟费率")
def update_tenant(tenant_id: UUID, data: TenantUpdate, request: Request, account: Admin):
    with request.app.state.database.connect() as conn:
        tenant = conn.execute(
            "SELECT role, enabled, tenant_policy FROM app_account WHERE id=%s FOR NO KEY UPDATE", (tenant_id,),
        ).fetchone()
        if tenant is None:
            raise HTTPException(404, "租户不存在")
        if not data.enabled and tenant["role"] == "admin":
            raise HTTPException(403, "不能停用管理员账号")
        conn.execute(
            """INSERT INTO tenant_policy_change (owner_id, actor_id, before_settings, after_settings)
               VALUES (%s,%s,%s::jsonb,%s::jsonb)""",
            (tenant_id, account.id,
             TenantUpdate(enabled=tenant["enabled"], policy=tenant["tenant_policy"]).model_dump_json(),
             data.model_dump_json()),
        )
        conn.execute(
            "UPDATE app_account SET enabled=%s, tenant_policy=%s::jsonb WHERE id=%s",
            (data.enabled, data.policy.model_dump_json(), tenant_id),
        )
        if not data.enabled:
            conn.execute("DELETE FROM auth_session WHERE account_id=%s", (tenant_id,))
