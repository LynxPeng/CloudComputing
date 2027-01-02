"""Fixed SSH receiver for the cloud K3s cluster. Runs from a root-owned copy."""
import copy
import hashlib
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
FONTS = Path("/opt/traincloud/fonts")
FONT_SIZE = 100 * 1024
FONT_COUNT = 512
FONT_LIMIT = 16 * 1024 * 1024
LIMIT = 8 * 1024 * 1024
MAP_LIMIT = 900_000
SERVICES = ("api", "controller", "web")


def font_digests(web):
    """Read the exact font set referenced by the built stylesheets."""
    digests = set()
    for path, raw in web.items():
        if path.endswith(".css"):
            for url in re.findall(rb"""url\(\s*['"]?(/fonts/[^'")\s]+)['"]?\s*\)""", raw):
                match = re.fullmatch(rb"/fonts/([0-9a-f]{64})\.woff2", url)
                if not match:
                    raise ValueError("Expected a content-addressed font URL")
                digests.add(match[1].decode("ascii"))
    if len(digests) > FONT_COUNT:
        raise ValueError("Too many font subsets")
    return digests


def missing_fonts(digests):
    if len(digests) > FONT_COUNT or any(not re.fullmatch("[0-9a-f]{64}", d) for d in digests):
        raise ValueError("Invalid font list")
    missing = []
    for digest in digests:
        path = FONTS / (digest + ".woff2")
        if not path.exists():
            missing.append(digest)
        elif hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError("Corrupt font in shared store")
    return missing


def install_fonts(data):
    """Only accept bounded, uncompressed WOFF2 files. Never replace published URLs."""
    if len(data) > FONT_LIMIT:
        raise ValueError("Font batch too large")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        if not 0 < len(archive.infolist()) <= FONT_COUNT:
            raise ValueError("Invalid font count")
        pending = {}
        for entry in archive.infolist():
            name = entry.filename
            if (not re.fullmatch(r"[0-9a-f]{64}\.woff2", name) or name in pending
                    or entry.compress_type != zipfile.ZIP_STORED or entry.file_size >= FONT_SIZE):
                raise ValueError("Invalid font entry")
            raw = archive.read(entry)
            if (len(raw) < 48 or raw[:4] != b"wOF2" or int.from_bytes(raw[8:12], "big") != len(raw)
                    or hashlib.sha256(raw).hexdigest() != name[:-6]):
                raise ValueError("Invalid font data or digest")
            pending[name] = raw
    missing = missing_fonts([name[:-6] for name in pending])
    if not missing:
        return
    with tempfile.TemporaryDirectory(dir=FONTS) as directory:
        for digest in missing:
            name = digest + ".woff2"
            staging = Path(directory) / name
            staging.write_bytes(pending[name])
            staging.chmod(0o644)
            os.link(staging, FONTS / name)


def code_parts(sha, code):
    """Pack whole files in deterministic, immutable, per-revision ConfigMaps."""
    parts = {}
    current = {}
    used = 0
    for filename, content in sorted(code.items(), key=lambda item: (item[0] == "_example_data.py", item[0])):
        size = len(content.encode("utf-8"))
        if size > MAP_LIMIT:
            raise ValueError(f"Single module exceeds ConfigMap budget: {filename}")
        if filename == "_example_data.py":
            parts["tc-examples-" + sha] = {filename: content}
            continue
        if not current or used + size > MAP_LIMIT:
            current = {}
            parts[f"tc-src-{sha}-{len(parts)}"] = current
            used = 0
        current[filename] = content
        used += size
    return parts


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
    required = {"__init__.py", "api.py", "jobs.py", "schema.sql", "controller.py", "worker.py"}
    if not required <= code.keys() or "index.html" not in web or not any(k.endswith(".js") for k in web):
        raise ValueError("Incomplete package")
    code_parts(sha, code)
    return sha, code, web


def kubectl(*args, body=None):
    command = ["/usr/local/bin/kubectl", "-n", "traincloud", *args]
    return subprocess.run(command, input=json.dumps(body) if body is not None else "",
                          capture_output=True, text=True, timeout=110, check=True).stdout


def save_map(sha, name, code):
    existing = kubectl("get", "cm", name, "--ignore-not-found", "-o", "json")
    if existing:
        item = json.loads(existing)
        if not item.get("immutable") or item.get("binaryData") or item["data"] != code:
            raise ValueError("Revision already has different code")
    else:
        kubectl("create", "-f", "-", body={"apiVersion": "v1", "kind": "ConfigMap", "immutable": True,
                "metadata": {"name": name, "labels": {"traincloud.io/release": sha}}, "data": code})


def save_release(sha, code, web):
    parts = code_parts(sha, code)
    for name, part in parts.items():
        save_map(sha, name, part)
    target = ROOT / sha
    if not target.exists():
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            temp = Path(directory) / "web"
            (temp / "assets").mkdir(parents=True)
            # The parent volume is read-only when the runtime mounts the font store.
            (temp / "fonts").mkdir()
            for path, raw in web.items():
                (temp / path).write_bytes(raw)
            temp.rename(target)
    if any((target / path).read_bytes() != raw for path, raw in web.items()):
        raise ValueError("Revision already has different web assets")
    return list(parts)


def template(previous, service, sha, names):
    new = copy.deepcopy(previous)
    new["metadata"].setdefault("annotations", {})["traincloud.io/revision"] = sha
    spec = new["spec"]
    container = next(c for c in spec["containers"] if c["name"] == service)
    if service == "web":
        volume = {"hostPath": {"path": str(ROOT / sha), "type": "Directory"}}
        path = "/usr/share/nginx/html"
        spec["volumes"] = [v for v in spec["volumes"] if v["name"] != "web-fonts"]
        spec["volumes"].append({"name": "web-fonts", "hostPath": {"path": str(FONTS), "type": "Directory"}})
        mounts = container["volumeMounts"]
        mounts[:] = [v for v in mounts if v["name"] != "web-fonts"]
        mounts.append({"name": "web-fonts", "mountPath": path + "/fonts", "readOnly": True})
    else:
        maps = [name for name in names if service == "api" or not name.startswith("tc-examples-")]
        volume = {"projected": {"sources": [{"configMap": {"name": name}} for name in maps]}}
        path = "/app/traincloud"
    if service == "controller":
        env = container.setdefault("env", [])
        env[:] = [item for item in env if item["name"] != "TRAINCLOUD_CODE_MAP"]
        env.append({"name": "TRAINCLOUD_CODE_MAP", "value": ",".join(maps)})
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
    digests = font_digests(web)
    if digests:
        digest = min(digests)
        if hashlib.sha256(curl(f"https://127.0.0.1/fonts/{digest}.woff2")).hexdigest() != digest:
            raise RuntimeError("Web font mismatch")


def current(service):
    return json.loads(kubectl("get", "deploy", "traincloud-" + service, "-o", "json"))["spec"]["template"]


def deploy(sha, code, web):
    if missing_fonts(font_digests(web)):
        raise ValueError("Missing shared fonts. Sync fonts before deploying.")
    names = save_release(sha, code, web)
    changed = {}
    try:
        for service in SERVICES:
            previous = current(service)
            new = template(previous, service, sha, names)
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
    print("Healthy cloud release", sha, flush=True)


def receive(stream):
    prefix = stream.read(10)
    if prefix == b"FONT-LIST\n":
        data = stream.read(FONT_COUNT * 65 + 1)
        if len(data) > FONT_COUNT * 65:
            raise ValueError("Invalid font request")
        for digest in missing_fonts(data.decode("ascii").splitlines()):
            print(digest)
    elif prefix == b"FONT-PUSH\n":
        install_fonts(stream.read(FONT_LIMIT + 1))
    else:
        deploy(*unpack(prefix + stream.read(LIMIT + 1 - len(prefix)), (ROOT / "RUNTIME").read_bytes()))


def main():
    import fcntl

    os.umask(0o022)
    with (ROOT / "deploy.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        receive(sys.stdin.buffer)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as exc:
        print("Deployment command failed:", exc.cmd[0], exc.returncode, (exc.stderr or "")[:500], file=sys.stderr)
        sys.exit(1)
