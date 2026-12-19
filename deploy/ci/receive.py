"""Fixed SSH receiver for the Beijing K3s installation. Runs from a root-owned copy."""
import copy
import fcntl
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path("/opt/traincloud/releases")
LIMIT = 8 * 1024 * 1024
SERVICES = ("api", "scaler", "controller", "web")


def unpack(data, runtime):
    if len(data) > LIMIT:
        raise ValueError("Package too large")
    files = {}
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        items = archive.infolist()
        if len(items) > 512 or sum(i.file_size for i in items) > 16 * 1024 * 1024:
            raise ValueError("Expanded package too large")
        for entry in items:
            path = entry.filename
            if path in files or not re.fullmatch(
                r"REVISION|RUNTIME|traincloud/[a-zA-Z0-9_]+\.(py|sql)|"
                r"web/dist/(index\.html|assets/[a-zA-Z0-9_.-]+\.(css|js|woff2|svg|png))", path
            ):
                raise ValueError("Invalid release path")
            files[path] = archive.read(entry)
    sha = files.pop("REVISION").decode("ascii").strip()
    if not re.fullmatch("[0-9a-f]{40}", sha):
        raise ValueError("Expected full commit SHA")
    if files.pop("RUNTIME") != runtime:
        raise ValueError("Runtime requirements changed. Update offline images and runtime manifest first.")
    code = {path.split("/")[1]: raw.decode() for path, raw in files.items() if path.startswith("traincloud/")}
    web = {path.removeprefix("web/dist/"): raw for path, raw in files.items() if path.startswith("web/")}
    required = {"__init__.py", "api.py", "jobs.py", "schema.sql", "controller.py", "pool_service.py", "worker.py"}
    if not required <= code.keys() or "index.html" not in web or not any(k.endswith(".js") for k in web):
        raise ValueError("Incomplete package")
    if sum(len(s.encode()) for s in code.values()) > 900_000:
        raise ValueError("Code no longer fits in one ConfigMap")
    return sha, code, web


def kubectl(*args, body=None):
    command = ["/usr/local/bin/kubectl", "-n", "traincloud", *args]
    return subprocess.run(command, input=json.dumps(body) if body is not None else "",
                          capture_output=True, text=True, timeout=110, check=True).stdout


def save_release(sha, code, web):
    name = "tc-code-" + sha
    existing = kubectl("get", "cm", name, "--ignore-not-found", "-o", "json")
    if existing:
        if json.loads(existing)["data"] != code:
            raise ValueError("Revision already has different code")
    else:
        kubectl("create", "-f", "-", body={"apiVersion": "v1", "kind": "ConfigMap", "immutable": True,
                "metadata": {"name": name, "labels": {"traincloud.io/release": sha}}, "data": code})
    target = ROOT / sha
    if not target.exists():
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            temp = Path(directory) / "web"
            (temp / "assets").mkdir(parents=True)
            for path, raw in web.items():
                (temp / path).write_bytes(raw)
            temp.rename(target)
    if any((target / path).read_bytes() != raw for path, raw in web.items()):
        raise ValueError("Revision already has different web assets")
    return name


def template(previous, service, sha, name):
    new = copy.deepcopy(previous)
    new["metadata"].setdefault("annotations", {})["traincloud.io/revision"] = sha
    spec = new["spec"]
    container = next(c for c in spec["containers"] if c["name"] == service)
    if service == "web":
        volume = {"hostPath": {"path": str(ROOT / sha), "type": "Directory"}}
        path = "/usr/share/nginx/html"
    else:
        volume = {"configMap": {"name": name}}
        path = "/app/traincloud"
    if service == "scaler":
        container["workingDir"] = "/app"
    if service == "controller":
        env = container.setdefault("env", [])
        env[:] = [item for item in env if item["name"] != "TRAINCLOUD_CODE_MAP"]
        env.append({"name": "TRAINCLOUD_CODE_MAP", "value": name})
    for entries, entry in [(spec["volumes"], volume),
                           (container["volumeMounts"], {"mountPath": path, "readOnly": True})]:
        entries[:] = [item for item in entries if item["name"] != "release-code"]
        entries.append({"name": "release-code", **entry})
    return new


def patch(service, before, after):
    changes = [{"op": "test", "path": "/spec/template", "value": before},
               {"op": "replace", "path": "/spec/template", "value": after}]
    kubectl("patch", "deployment/traincloud-" + service, "--type=json", "--patch", json.dumps(changes))


def wait(service):
    print(kubectl("rollout", "status", "deployment/traincloud-" + service, "--timeout=90s"), flush=True)


def health(web):
    ip = kubectl("get", "svc", "traincloud-api", "-o", "jsonpath={.spec.clusterIP}")
    def curl(url):
        return subprocess.check_output(["/usr/bin/curl", "-kfsS", "--noproxy", "*", "--max-time", "5",
                                        "--retry", "4", "--retry-connrefused", url], timeout=50)
    if json.loads(curl(f"http://{ip}:8000/healthz"))["status"] != "ok":
        raise RuntimeError("Database health check failed")
    if curl("https://127.0.0.1/") != web["index.html"]:
        raise RuntimeError("Wrong web revision")
    asset = next(k for k in web if k.endswith(".js"))
    if curl("https://127.0.0.1/" + asset) != web[asset]:
        raise RuntimeError("Web asset mismatch")


def current(service):
    return json.loads(kubectl("get", "deploy", "traincloud-" + service, "-o", "json"))["spec"]["template"]


def deploy(sha, code, web):
    name = save_release(sha, code, web)
    changed = {}
    try:
        for service in SERVICES:
            previous = current(service)
            new = template(previous, service, sha, name)
            if new != previous:
                patch(service, previous, new)
                changed[service] = previous
            wait(service)
        health(web)
    except Exception:
        for service, previous in reversed(changed.items()):
            try:
                live = current(service)
                if live["metadata"]["annotations"]["traincloud.io/revision"] == sha:
                    patch(service, live, previous)
                    wait(service)
            except Exception:
                print("Manual rollback required for", service, file=sys.stderr)
        raise
    print("Healthy Beijing release", sha, flush=True)


def main():
    os.umask(0o022)
    with (ROOT / "deploy.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        deploy(*unpack(sys.stdin.buffer.read(LIMIT + 1), (ROOT / "RUNTIME").read_bytes()))


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as exc:
        print("Deployment command failed:", exc.cmd[0], exc.returncode, (exc.stderr or "")[:500], file=sys.stderr)
        sys.exit(1)
