"""Private operations worker. No HTTP listener and no commands supplied by callers."""
import json
import re
import time
from threading import Lock
from concurrent.futures import ThreadPoolExecutor
from urllib.request import Request, urlopen

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from kubernetes import client, config
from kubernetes.stream import stream

QUEUE = "training"
GROUP = "kueue.x-k8s.io"
NS = "traincloud"
HDFS = "traincloud-hdfs"
REDIS = "traincloud-redis"
STREAM = "traincloud-stream"


def run(ns, pod, container, script, timeout=12):
    # All command strings and Kubernetes targets below are fixed by the worker.
    with client.ApiClient() as api:
        ws = stream(client.CoreV1Api(api).connect_get_namespaced_pod_exec,
                    pod, ns, container=container, command=["sh", "-ec", script],
                    stdout=True, stderr=False, stdin=False, tty=False, _preload_content=False,
                    _request_timeout=timeout)
        try:
            ws.run_forever(timeout=timeout)
            if ws.returncode != 0:
                raise RuntimeError("probe incomplete")
            return ws.read_stdout().strip()
        finally:
            ws.close()


def redis_cmd(n, command, sentinel=False):
    return run(REDIS, f"cache-{n}", "sentinel" if sentinel else "redis",
               'export REDISCLI_AUTH="$INTERNAL"; redis-cli --raw -p '
               + ("26379 " if sentinel else "6379 ") + command)


def cache_status():
    replies = []
    voters = []
    for n in range(3):
        try:
            info = dict(line.split(":", 1) for line in redis_cmd(n, "info").splitlines() if ":" in line)
            if info.get("role") == "master":
                replies.append((n, info))
            names = redis_cmd(n, "sentinel get-master-addr-by-name traincloud", True).splitlines()
            if names and redis_cmd(n, "sentinel ckquorum traincloud", True).startswith("OK"):
                voters.append(names[0].split(".")[0])
        except Exception:
            continue
    if len(replies) != 1:
        raise RuntimeError("master")
    n, info = replies[0]
    primary = f"cache-{n}"
    replicas = int(info["connected_slaves"])
    votes = voters.count(primary)
    return {"primary": primary, "replicas": replicas, "votes": votes,
            "healthy": votes == 3 and replicas == 2 and info["aof_last_write_status"] == "ok"
                       and info["rdb_last_bgsave_status"] == "ok",
            "memory": int(info["used_memory"]), "limit": int(info["maxmemory"]),
            "hits": int(info["keyspace_hits"]), "misses": int(info["keyspace_misses"]),
            "aof": info["aof_last_write_status"], "snapshot": int(info["rdb_last_save_time"])}


def dfs_status():
    roles = {}
    for n in range(2):
        pod = f"nn-{n}"
        try:
            result = run(HDFS, pod, "hadoop",
                         "curl -m 3 -fsS 'http://localhost:9870/jmx?qry=Hadoop:service=NameNode,name=FSNamesystem'")
            roles[pod] = json.loads(result)["beans"][0]["tag.HAState"]
        except Exception:
            roles[pod] = "unknown"
    if list(roles.values()).count("active") != 1:
        raise RuntimeError("active")
    active = next(name for name, state in roles.items() if state == "active")
    result = run(HDFS, active, "hadoop",
                 "curl -m 3 -fsS 'http://localhost:9870/jmx?qry=Hadoop:service=NameNode,name=FSNamesystemState'")
    info = json.loads(result)["beans"][0]
    return {"primary": active, "roles": roles, "nodes": info["NumLiveDataNodes"],
            "remaining": info["CapacityRemaining"], "total": info["CapacityTotal"],
            "degraded": info["LowRedundancyBlocks"], "healthy": "standby" in roles.values()
            and info["NumLiveDataNodes"] >= 2 and info["LowRedundancyBlocks"] == 0}


def queue_status():
    with client.ApiClient() as api:
        obj = client.CustomObjectsApi(api).get_namespaced_custom_object(
            GROUP, "v1beta2", NS, "localqueues", QUEUE, _request_timeout=4)
    s = obj["status"]
    held = obj["spec"].get("stopPolicy", "None")
    return {"primary": held, "version": obj["metadata"]["resourceVersion"],
            "healthy": held == "Hold" or any(c["type"] == "Active" and c["status"] == "True"
                                                for c in s.get("conditions", [])),
            "pending": s.get("pendingWorkloads"), "admitted": s.get("admittedWorkloads"),
            "queue": obj["spec"]["clusterQueue"]}


def flink(path, post=False):
    req = Request("http://127.0.0.1:8081" + path, b'{"checkpointType":"CONFIGURED"}' if post else None,
                  headers={"Content-Type": "application/json"})
    with urlopen(req, timeout=4) as response:
        return json.load(response)


def flink_status():
    job, = flink("/jobs")["jobs"]
    job_id = job["id"]
    if not re.fullmatch("[a-f0-9]{32}", job_id):
        raise ValueError
    stats = flink(f"/jobs/{job_id}/checkpoints")
    counts = stats["counts"]
    latest = stats["latest"].get("completed") or {}
    return {"primary": job_id, "state": job["status"], "completed": counts["completed"],
            "failed": counts["failed"], "in_progress": counts["in_progress"],
            "last_at": latest.get("latest_ack_timestamp"), "duration": latest.get("end_to_end_duration"),
            "healthy": job["status"] == "RUNNING" and bool(latest) and
                       time.time() * 1000 - latest["latest_ack_timestamp"] < 90000}


def kafka_status():
    cmd = """export KAFKA_HEAP_OPTS='-Xms24m -Xmx112m -XX:ActiveProcessorCount=1'
/opt/kafka/bin/kafka-get-offsets.sh --bootstrap-server localhost:9092 --topic traincloud.v1
/opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group traincloud-s2"""
    result = run(STREAM, "kafka-0", "broker", cmd, timeout=25)
    ends, offsets = {}, {}
    for line in result.splitlines():
        if line.startswith("traincloud.v1:"):
            _, partition, end = line.split(":")
            ends[partition] = int(end)
        parts = line.split()
        if parts[:2] == ["traincloud-s2", "traincloud.v1"] and parts[3].isdigit():
            offsets[parts[2]] = int(parts[3])
    if not ends:
        raise RuntimeError("broker")
    lag = sum(max(0, end - offsets.get(p, 0)) for p, end in ends.items())
    return {"primary": "traincloud.v1", "partitions": len(ends), "offset": sum(ends.values()),
            "lag": lag, "healthy": len(ends) == 3}


PROBES = {"redis": cache_status, "hdfs": dfs_status, "kueue": queue_status,
          "flink": flink_status, "kafka": kafka_status}
LOCKS = {name: Lock() for name in PROBES}


def publish(db, name, data):
    db.execute("""INSERT INTO ops_reading(component,value) VALUES (%s,%s)
        ON CONFLICT(component) DO UPDATE SET value=excluded.value,sampled_at=clock_timestamp()""",
               (name, Jsonb(data)))


def sample(db, name):
    with LOCKS[name]:
        try:
            publish(db, name, PROBES[name]())
        except Exception as exc:
            print(name, type(exc).__name__, flush=True)
            publish(db, name, {"unavailable": True})


def execute(db, component, action, expected):
    data = PROBES[component]()
    publish(db, component, data)
    if action == "inspect":
        return "已重新采集组件状态"
    if data["primary"] != expected:
        return None
    if action == "failover":
        if not data["healthy"] or db.execute("SELECT active FROM ops_busy").fetchone()["active"]:
            return None
        if component == "redis":
            if redis_cmd(0, "sentinel failover traincloud", True) != "OK":
                return None
        elif component == "hdfs":
            src, dst = ("nn0", "nn1") if expected == "nn-0" else ("nn1", "nn0")
            run(HDFS, data["primary"], "hadoop", f"hdfs haadmin -failover {src} {dst}", 40)
        else:
            return None
        for _ in range(25):
            time.sleep(1)
            try:
                after = PROBES[component]()
                if after["primary"] != expected and after["healthy"]:
                    return f"{expected} → {after['primary']}，冗余已恢复"
            except Exception:
                continue
        raise TimeoutError
    if (component, action) == ("redis", "snapshot"):
        index = int(data["primary"][-1])
        if "started" not in redis_cmd(index, "bgsave").lower():
            return None
        for _ in range(15):
            time.sleep(1)
            if cache_status()["snapshot"] > data["snapshot"]:
                return "RDB 快照已保存"
        raise TimeoutError
    if component == "kueue" and (action, expected) in {("hold", "None"), ("resume", "Hold")}:
        target = "Hold" if action == "hold" else "None"
        with client.ApiClient() as api:
            client.CustomObjectsApi(api).patch_namespaced_custom_object(
                GROUP, "v1beta2", NS, "localqueues", QUEUE,
                {"metadata": {"resourceVersion": data["version"]}, "spec": {"stopPolicy": target}},
                _request_timeout=5)
        if queue_status()["primary"] != target:
            raise RuntimeError
        return "已暂停新任务准入" if action == "hold" else "已恢复准入"
    if (component, action) == ("flink", "checkpoint") and not data["in_progress"]:
        path = f"/jobs/{data['primary']}/checkpoints"
        trigger = flink(path, True)["request-id"]
        for _ in range(25):
            time.sleep(1)
            res = flink(f"{path}/{trigger}")
            if res["status"]["id"] == "COMPLETED":
                if "checkpointId" in res["operation"]:
                    return f"检查点 #{res['operation']['checkpointId']} 已完成"
                return None
        raise TimeoutError
    return None


def process(db):
    row = db.execute("""UPDATE ops_request SET state='running'
        WHERE state='queued' AND created_at>now()-interval '45 seconds'
        RETURNING id,component,action,expected""").fetchone()
    if not row:
        return
    name = row["component"]
    try:
        with LOCKS[name]:
            result = execute(db, name, row["action"], row["expected"])
        state = "succeeded" if result else "failed"
    except Exception as exc:
        print(name, type(exc).__name__, flush=True)
        state, result = "unknown", "未能确认执行结果，请核对组件状态"
    if name in PROBES and row["action"] != "inspect":
        sample(db, name)
    db.execute("""UPDATE ops_request SET state=%s,result=%s,finished_at=clock_timestamp()
                  WHERE id=%s AND state='running'""",
               (state, result or "前置条件不满足或组件未接受请求", row["id"]))


if __name__ == "__main__":
    config.load_incluster_config()
    with psycopg.connect(host="traincloud-postgres.traincloud.svc.cluster.local", user="tc_ops",
                         autocommit=True, row_factory=dict_row, connect_timeout=5) as db, ThreadPoolExecutor(5) as pool:
        next_at, running = {}, {}
        while True:
            for name in PROBES:
                if time.monotonic() >= next_at.get(name, 0) and (name not in running or running[name].done()):
                    running[name] = pool.submit(sample, db, name)
                    next_at[name] = time.monotonic() + (90 if name == "kafka" else 12)
            process(db)
            time.sleep(1)
