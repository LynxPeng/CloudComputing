"""Single-writer K3s capacity loop. Persist intent before billing-changing requests."""
import hashlib
import json
import os
from pathlib import Path
import secrets
import string
import time
from uuid import uuid4

from kubernetes import client, config
from kubernetes.client.exceptions import ApiException

from traincloud.ecs_pool import ECS, SKU, FALLBACK, HOUR_LIMIT, CloudError, utc
from traincloud.elastic import (IDLE_SECONDS, START_TIMEOUT, active, bound_to, gated,
                                idle_expired, plan, requests, resources)
from traincloud.jobs import POOL_LABEL, REJECTED, POOL_GATE


def ready(node):
    return (not node.spec.unschedulable and not node.metadata.deletion_timestamp
            and any(c.type == "Ready" and c.status == "True" for c in node.status.conditions))


def bootstrap(core, cfg, name, now):
    """Short-lived bootstrap secret with the same group and CA pin as k3s token create."""
    alphabet = string.ascii_lowercase + string.digits
    key, secret = ["".join(secrets.choice(alphabet) for _ in range(n)) for n in (6, 16)]
    core.create_namespaced_secret("kube-system", {
        "apiVersion": "v1", "kind": "Secret", "metadata": {"name": "bootstrap-token-" + key},
        "type": "bootstrap.kubernetes.io/token", "stringData": {
            "token-id": key, "token-secret": secret, "expiration": utc(now + 1200),
            "auth-extra-groups": "system:bootstrappers:k3s:default-node-token",
            "usage-bootstrap-authentication": "true", "usage-bootstrap-signing": "true"}}, _request_timeout=10)
    ca = Path("/var/run/secrets/kubernetes.io/serviceaccount/ca.crt")
    values = dict(cfg["hashes"], MASTER=cfg["master"], POOL=cfg["pool"], NAME=name,
                  TOKEN=f"K10{hashlib.sha256(ca.read_bytes()).hexdigest()}::{key}.{secret}")
    data = Path("/config/agent.sh").read_text()
    for k, v in values.items():
        data = data.replace("@" + k + "@", v)
    return data


class Pool:
    def __init__(self, core, cloud, path):
        self.core, self.cloud, self.path = core, cloud, path
        self.cfg = cloud.cfg
        self.ns = self.cfg["namespace"]
        self.state = json.loads(path.read_text()) if path.exists() else {"leases": [], "events": []}
        self.records = self.state["leases"]
        self.last_inventory = self.last_quote = self.price = 0
        self.rows = {}

    def save(self):
        temp = self.path.with_suffix(".tmp")
        with temp.open("w") as out:
            json.dump(self.state, out, ensure_ascii=False)
            out.flush()
            os.fsync(out.fileno())
        temp.replace(self.path)

    def event(self, name, action):
        self.state["events"] = [{"time": utc(time.time()), "name": name, "action": action},
                                *self.state["events"][:39]]
        print(name, action, flush=True)
        self.save()

    def inventory(self, now):
        rows = self.cloud.inventory()
        self.rows = {}
        for row in rows:
            rec = next((r for r in self.records if r["name"] == row["InstanceName"]), None)
            if not rec:
                raise CloudError("UnregisteredWorker")
            self.cloud.check(row, dict(rec, id=rec.get("id", row["InstanceId"])))
            rec.update(id=row["InstanceId"], seen=now,
                       ip=row["VpcAttributes"]["PrivateIpAddress"]["IpAddress"][0])
            self.rows[rec["name"]] = row
        self.last_inventory = now
        self.save()

    def create(self, now):
        key = uuid4().hex
        name = "tc-" + key[:16]
        data = bootstrap(self.core, self.cfg, name, now)
        rec = dict(name=name, token=key, started=now, rate=self.price, expiry=int(now+21600),
                   sku=self.cloud.sku, switch=self.cfg["switch"])
        self.records.append(rec)
        self.event(name, "申请按量计算节点")
        try:
            rec["id"] = self.cloud.create(name, key, data, rec["expiry"])
        except CloudError as exc:
            code = str(exc)
            if code in {"OperationDenied.NoStock", "Zone.NotOnSale", "InvalidResourceType.NotSupported",
                        "InsufficientBalance", "Forbidden.RAM", "QuotaExceed.AfterpayInstance"}:
                self.records.remove(rec)
                self.event(name, "申请被拒：" + code)
                if code in {"OperationDenied.NoStock", "Zone.NotOnSale", "InvalidResourceType.NotSupported"} and self.cloud.sku == SKU:
                    self.cloud.sku = FALLBACK
                    self.price = self.cloud.quote()
                    if self.price + sum(r["rate"] for r in self.records) > HOUR_LIMIT:
                        return "资源不足：备选规格将超过每小时 2 元的含盘预算。"
                    return self.create(now)
                return "资源不足：云端申请失败 " + code
            self.event(name, "申请结果待核对：" + code)
            raise
        finally:
            self.save()
            self.last_inventory = 0

    def pods(self):
        data = self.core.list_pod_for_all_namespaces(_request_timeout=12)
        if data.metadata._continue:
            raise CloudError("IncompletePodList")
        return [p for p in data.items if active(p)]

    def release(self, rec, node, now):
        name = rec["name"]
        if node:
            if not node.spec.unschedulable:
                self.core.patch_node(name, {"metadata": {"resourceVersion": node.metadata.resource_version},
                                            "spec": {"unschedulable": True}}, _request_timeout=10)
            if any(bound_to(p) == name for p in self.pods()):
                rec.pop("idle", None)
                if not node.spec.unschedulable:
                    self.core.patch_node(name, {"spec": {"unschedulable": False}}, _request_timeout=10)
                return
        self.cloud.mutate(rec)
        rec["deleting"] = now
        self.event(name, "已请求释放按量实例")
        self.last_inventory = 0

    def sync(self, now, pods, nodes):
        free, waiting = {}, []
        for rec in list(self.records):
            name = rec["name"]
            node = nodes.get(name)
            if node and (name == self.cfg["node"] or
                         node.metadata.labels.get(POOL_LABEL) != self.cfg["pool"] or
                         "node-role.kubernetes.io/control-plane" in node.metadata.labels or
                         rec.get("ip") not in [a.address for a in node.status.addresses if a.type == "InternalIP"]):
                raise CloudError("NodeIdentityMismatch")
            assigned = [p for p in pods if bound_to(p) == name]
            rec["jobs"] = len(assigned)
            if name not in self.rows:
                # Account for propagation delays and ambiguous RunInstances responses.
                if now - rec.get("seen",rec["started"]) < (45 if "seen" in rec else START_TIMEOUT):
                    if "deleting" not in rec:
                        waiting.append(name)
                    continue
                if node:
                    self.core.delete_node(name, body=client.V1DeleteOptions(
                        preconditions=client.V1Preconditions(uid=node.metadata.uid)), _request_timeout=10)
                self.records.remove(rec)
                self.event(name, "云端已确认实例不存在")
                continue
            if "deleting" in rec:
                if now - rec["deleting"] > 90:
                    self.release(rec, node, now)
                continue
            if not node or not ready(node):
                rec["phase"] = "离线" if rec.get("joined") else "初始化中"
                if rec.get("joined"):
                    if idle_expired(rec, bool(assigned), now):
                        self.release(rec, node, now)
                elif now - rec["started"] >= START_TIMEOUT:
                    self.release(rec, node, now)
                else:
                    waiting.append(name)
                continue
            if not rec.get("joined"):
                rec["joined"] = now
                self.event(name, "计算节点就绪")
            rec["phase"] = "运行中" if assigned else "空闲"
            if rec["expiry"] - now < 18000:
                self.cloud.mutate(rec, int(now+21600))
                rec["expiry"] = int(now+21600)
                self.save()
            avail = resources(node.status.allocatable)
            for p in assigned:
                avail -= requests(p)
            free[name] = avail
        return free, waiting

    def reconcile(self, now):
        pods = self.pods()
        demand = sorted([p for p in pods if p.metadata.namespace == self.ns and gated(p)
                         and p.metadata.labels.get(POOL_LABEL) == self.cfg["pool"]
                         and p.metadata.labels.get("app.kubernetes.io/name") == "traincloud-worker"],
                        key=lambda p: (p.metadata.creation_timestamp, p.metadata.name))
        nodes = {n.metadata.name: n for n in self.core.list_node(_request_timeout=10).items}
        if now - self.last_inventory > 30 or demand:
            self.inventory(now)
        free, waiting = self.sync(now, pods, nodes)
        needs = [(p, requests(p)) for p in demand]
        rates = [r["rate"] for r in self.records]
        if demand:
            self.cloud.sku = SKU
            self.price = self.cloud.quote()
            self.last_quote = now
        reserved = set()
        for pod, action, target in plan(free, waiting, needs, rates, self.price):
            if action == "create":
                reason = self.create(now)
                if not reason:
                    break  # Re-list after each real allocation before making another purchase.
                action, target = "reject", reason
            if action == "wait":
                continue
            patch = [{"op": "test", "path": "/metadata/resourceVersion", "value": pod.metadata.resource_version}]
            if action == "assign":
                reserved.add(target)
                gate = next(i for i,g in enumerate(pod.spec.scheduling_gates) if g.name == POOL_GATE)
                patch.extend([{"op": "add", "path": "/spec/nodeSelector/kubernetes.io~1hostname", "value": target},
                              {"op": "remove", "path": f"/spec/schedulingGates/{gate}"}])
            else:
                patch.append({"op": "add", "path": "/metadata/annotations",
                              "value": {**(pod.metadata.annotations or {}), REJECTED: target}})
            self.core.patch_namespaced_pod(pod.metadata.name, self.ns, patch, _request_timeout=10)
            self.event(pod.metadata.name, "调度到 " + target if action == "assign" else target)
        for rec in self.records:
            name = rec["name"]
            if name in free and idle_expired(rec, rec["jobs"] or name in reserved, now):
                self.release(rec, nodes[name], now)
        self.save()
        self.publish(now, len(demand), None)

    def publish(self, now, pending, error):
        rows = [{"name": r["name"], "id": r.get("id"), "sku": r["sku"], "jobs": r.get("jobs", 0),
                 "phase": "释放中" if r.get("deleting") else r.get("phase","初始化中"),
                 "started": utc(r["started"]), "rate": r["rate"]/1000,
                 "idle": int(now-r["idle"]) if "idle" in r else None} for r in self.records]
        snapshot = dict(updated=utc(now), pending=pending, nodes=rows, events=self.state["events"],
                        rate=sum(r["rate"] for r in self.records)/1000, limit=HOUR_LIMIT/1000,
                        idleSeconds=IDLE_SECONDS, sku=SKU, error=error)
        self.core.patch_namespaced_config_map("traincloud-pool-status", self.ns,
            {"data": {"status": json.dumps(snapshot, ensure_ascii=False)}}, _request_timeout=10)


def main():
    import fcntl

    config.load_incluster_config()
    lock = open("/state/leader.lock","a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    core = client.CoreV1Api()
    pool = Pool(core, ECS(json.loads(Path("/config/pool.json").read_text())), Path("/state/leases.json"))
    while True:
        try:
            pool.reconcile(time.time())
        except Exception as exc:
            reason = str(exc) if isinstance(exc, CloudError) else type(exc).__name__
            if isinstance(exc, ApiException):
                reason += " " + str(exc.status)
            print("reconcile failed", reason, flush=True)
            try:
                pool.publish(time.time(), None, reason)
            except Exception:
                pass
        time.sleep(10)


if __name__ == "__main__":
    main()
