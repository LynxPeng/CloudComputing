"""Immutable prepared splits in the internal two-replica WebHDFS store."""
import hashlib
import json
import os
import re
import time
from contextlib import contextmanager, nullcontext
from contextvars import ContextVar
from http.client import HTTPConnection, HTTPException
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlencode, urlsplit
from uuid import UUID, uuid4

DOMAIN = "dfs.traincloud-hdfs.svc.cluster.local"
NAMENODES = tuple(f"nn-{i}.{DOMAIN}" for i in range(2))
DATANODES = {f"dn-{i}.{DOMAIN}" for i in range(2)}
_tenant = ContextVar("hdfs_tenant", default=None)


def private_root(owner):
    return f"/traincloud/private/{UUID(str(owner))}"


def private_source(path, owner, version):
    prefix = f"hdfs-private/{UUID(str(owner))}/{UUID(str(version))}-"
    match = re.fullmatch(re.escape(prefix) + r"([0-9a-f]{64})\.(jsonl|parquet)", path)
    if not match:
        raise ValueError("Private dataset does not belong to this task or version")
    return private_root(owner) + "/" + path.split("/")[-1], match[1], match[2]


@contextmanager
def tenant(owner, *, create=False):
    """Only accept the server-resolved account or the controller's task owner."""
    uid = UUID(str(owner))
    token = _tenant.set(uid)
    try:
        if create:
            path = private_root(uid)
            if not operation(path, "MKDIRS", "PUT", permission="700")["boolean"]:
                raise WebHDFSError("Could not create private directory")
            status = operation(path, "GETFILESTATUS")["FileStatus"]
            if (status["owner"], status["permission"], status["type"]) != ("tc" + uid.hex, "700", "DIRECTORY"):
                raise WebHDFSError("Unexpected private directory owner or permissions")
        yield
    finally:
        _tenant.reset(token)


def target(location, path):
    url = urlsplit(location)
    if (url.scheme != "http" or url.hostname not in DATANODES or url.port != 9864
            or url.username is not None or url.path != "/webhdfs/v1" + path):
        raise ValueError("Unexpected WebHDFS DataNode redirect")
    return url.hostname, url.path + "?" + url.query


class WebHDFSError(RuntimeError):
    """A permanent HTTP error, distinct from a transient transport failure."""


def _request(host, path, op, method, query, timeout):
    conn = HTTPConnection(host, 9870, timeout=timeout)
    try:
        conn.request("GET", "/isActive")
        health = conn.getresponse()
        health.read()
        if health.status != 200:
            raise ConnectionError(f"{host} is not active (HTTP {health.status})")
        conn.request(method, f"/webhdfs/v1{path}?{query}")
        response = conn.getresponse()
        if response.status == 307 and op in {"OPEN", "CREATE"}:
            return target(response.getheader("Location"), path)
        if response.status == 404 and op == "GETFILESTATUS":
            return None
        if response.status == 404 and op == "RENAME":
            # A previous request may have committed just before losing the reply.
            return {"boolean": False}
        if response.status != 200 or op in {"OPEN", "CREATE"}:
            try:
                reason = json.load(response).get("RemoteException", {}).get("exception")
            except ValueError:
                reason = None
            if reason in {"StandbyException", "RetriableException", "SafeModeException"} or response.status in {502, 503, 504}:
                raise ConnectionError(f"{host} temporarily unavailable: {reason or response.status}")
            raise WebHDFSError(f"WebHDFS {op} returned HTTP {response.status} ({reason})")
        return json.load(response)
    finally:
        conn.close()


def operation(path, op, method="GET", **params):
    # CREATE only asks the NameNode for a redirect. Never replay a DataNode
    # upload here. RENAME and DELETE only address unique temporary paths.
    uid = _tenant.get()
    if uid is not None:
        root = private_root(uid)
        for candidate in (path, params.get("destination", path)):
            if (candidate != root and not candidate.startswith(root + "/")) or ".." in candidate.split("/"):
                raise WebHDFSError("Private path outside tenant directory")
    elif path.startswith("/traincloud/private/"):
        raise WebHDFSError("Missing private storage identity")
    query = urlencode({"op": op, **params, "user.name": "tc" + uid.hex if uid else "traincloud"})
    deadline = time.monotonic() + 60
    delay = 0.5
    last = None
    while True:
        for host in NAMENODES:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"No active NameNode for WebHDFS {op} within 60s") from last
            try:
                return _request(host, path, op, method, query, min(5, remaining))
            except (OSError, HTTPException) as exc:
                last = exc
        time.sleep(max(0, min(delay, deadline - time.monotonic())))
        delay = min(3, 2 * delay)


def publish(source, path, size):
    status = operation(path, "GETFILESTATUS")
    if status:
        if status["FileStatus"]["length"] != size:
            raise ValueError("HDFS split length mismatch")
        return
    temporary = f"{path}.{uuid4()}.pending"
    host, url = operation(temporary, "CREATE", "PUT", replication=2, overwrite="false")
    conn = HTTPConnection(host, 9864, timeout=90)
    try:
        stream = (BytesIO(source) if isinstance(source, bytes) else
                  source.open("rb") if isinstance(source, Path) else nullcontext(source))
        with stream as data:
            conn.request("PUT", url, body=data, headers={"Content-Length": str(size),
                                                       "Content-Type": "application/octet-stream"})
            response = conn.getresponse()
            if response.status != 201:
                raise OSError(f"DataNode CREATE returned HTTP {response.status}")
        # Another task may have published this immutable version concurrently.
        if not operation(temporary, "RENAME", "PUT", destination=path)["boolean"]:
            committed = operation(path, "GETFILESTATUS")
            if not committed or committed["FileStatus"]["length"] != size:
                raise OSError("Could not commit HDFS split")
            operation(temporary, "DELETE", "DELETE")
    except Exception:
        try:
            operation(temporary, "DELETE", "DELETE")
        except (OSError, WebHDFSError):
            pass
        raise
    finally:
        conn.close()


def chunks(path, block_size=1024 * 1024):
    host, url = operation(path, "OPEN")
    conn = HTTPConnection(host, 9864, timeout=90)
    try:
        conn.request("GET", url)
        response = conn.getresponse()
        if response.status != 200:
            raise OSError(f"DataNode OPEN returned HTTP {response.status}")
        while chunk := response.read(block_size):
            yield chunk
    finally:
        conn.close()


def download(path, destination, expected):
    """Read and verify an immutable file. Passing None verifies without a local copy."""
    digest = hashlib.sha256()
    with (destination.open("xb") if destination is not None else nullcontext()) as stream:
        for chunk in chunks(path):
            digest.update(chunk)
            if stream is not None:
                stream.write(chunk)
    if digest.hexdigest() != expected:
        raise ValueError("HDFS split checksum mismatch")


@contextmanager
def staged_dataset(source, version):
    import torch.distributed as dist

    manifest = {}
    if not dist.is_initialized() or dist.get_rank() == 0:
        for split in ("train", "validation"):
            file = source / f"{split}.jsonl"
            with file.open("rb") as stream:
                sha = hashlib.file_digest(stream, "sha256").hexdigest()
            path = f"/traincloud/datasets/{UUID(version)}/{split}-{sha}.jsonl"
            size = file.stat().st_size
            publish(file, path, size)
            manifest[split] = {"path": path, "sha256": sha, "bytes": size}
    if dist.is_initialized():
        payload = [manifest]
        dist.broadcast_object_list(payload, src=0)
        manifest = payload[0]
    with TemporaryDirectory() as folder:
        for split, item in manifest.items():
            download(item["path"], Path(folder) / f"{split}.jsonl", item["sha256"])
            print(f"WebHDFS verified rank={os.getenv('RANK', '0')} split={split} bytes={item['bytes']}", flush=True)
        yield Path(folder), manifest
