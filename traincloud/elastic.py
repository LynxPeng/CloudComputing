"""Capacity planning for independent, gated Jobs. Does not replicate an optimizer."""
from dataclasses import dataclass
from decimal import Decimal

from kubernetes.utils.quantity import parse_quantity

from traincloud.ecs_pool import HOUR_LIMIT
from traincloud.jobs import POOL_GATE, REJECTED

IDLE_SECONDS = 1800
MAX_WORKERS = 2
START_TIMEOUT = 1200
BUDGET_REASON = "资源不足：新增计算节点将超过资源池每小时 2 元的含盘预算。"
SIZE_REASON = "资源不足：单个容器的请求超出计算节点的可分配容量。"


@dataclass(frozen=True)
class Resources:
    cpu: int
    memory: int
    pods: int = 1

    def fits(self, other):
        return self.cpu >= other.cpu and self.memory >= other.memory and self.pods >= other.pods

    def __sub__(self, other):
        return Resources(self.cpu - other.cpu, self.memory - other.memory, self.pods - other.pods)


# 4 vCPU / 8 GiB less kubelet reservation, OS, eviction margin.
CAPACITY = Resources(3600, 7168, 100)


def resources(spec):
    def value(key, unit):
        return int((parse_quantity(spec.get(key, "0")) * Decimal(unit)).to_integral_value(rounding="ROUND_CEILING"))
    return Resources(value("cpu", 1000), value("memory", 1) // 1048576 +
                     int(value("memory", 1) % 1048576 != 0), int(spec.get("pods", 1)))


def requests(pod):
    def request(c):
        return resources(c.resources.requests or {})
    normal = [request(c) for c in pod.spec.containers]
    initial = [request(c) for c in pod.spec.init_containers or []]
    overhead = resources(pod.spec.overhead or {})
    def total(key):
        return max(sum(getattr(x, key) for x in normal),
                   max((getattr(x, key) for x in initial), default=0)) + getattr(overhead, key)
    return Resources(total("cpu"), total("memory"))


def active(pod):
    return pod.status.phase not in {"Failed", "Succeeded"} or pod.metadata.deletion_timestamp is not None


def gated(pod):
    return (active(pod) and not pod.metadata.deletion_timestamp and not pod.spec.node_name
            and not (pod.metadata.annotations or {}).get(REJECTED)
            and any(g.name == POOL_GATE for g in pod.spec.scheduling_gates or []))


def bound_to(pod):
    return pod.spec.node_name or (pod.spec.node_selector or {}).get("kubernetes.io/hostname")


def plan(free, waiting, demand, rates, price):
    """Prefer the fullest suitable existing machine, then upcoming capacity. All leases count."""
    bins = {**free, **dict.fromkeys(waiting, CAPACITY)}
    reserved = sum(max(rate, price) for rate in rates)
    count = len(rates)
    for task, need in demand:
        if not CAPACITY.fits(need):
            yield task, "reject", SIZE_REASON
            continue
        choices = [key for key, available in bins.items() if available.fits(need)]
        if choices:
            key = min(choices, key=lambda k: (k not in free, bins[k].memory, bins[k].cpu, k))
            bins[key] -= need
            yield task, "assign" if key in free else "wait", key
        elif price <= 0:
            yield task, "wait", None
        elif reserved + price > HOUR_LIMIT or count >= MAX_WORKERS:
            yield task, "reject", BUDGET_REASON if reserved + price > HOUR_LIMIT else "资源不足：已达到计算节点数量上限。"
        else:
            reserved += price
            count += 1
            bins[f"new-{count}"] = CAPACITY - need
            yield task, "create", None


def idle_expired(record, occupied, now):
    if occupied:
        record.pop("idle", None)
        return False
    return now - record.setdefault("idle", now) >= IDLE_SECONDS
