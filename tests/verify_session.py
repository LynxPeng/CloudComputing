"""Open a session for the HTTP verification scripts."""

import getpass
import json
import os
import time
from hashlib import sha256
from http.cookies import SimpleCookie
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def session_opener(base: str):
    address = urlsplit(base)
    if address.scheme != "https" and (address.scheme != "http" or address.hostname not in {"127.0.0.1", "localhost", "::1"}):
        raise ValueError("Use HTTPS or a local Kubernetes port-forward for verification")
    email = os.environ.get("SMOKE_EMAIL") or input("TrainCloud email: ")
    password = os.environ.get("SMOKE_PASSWORD") or getpass.getpass("TrainCloud password: ")
    opener = build_opener(NoRedirect())
    portal = os.getenv("SMOKE_PORTAL", "user")
    if portal not in {"user", "admin"}:
        raise ValueError("SMOKE_PORTAL must be user or admin")
    opener.addheaders = [("X-TrainCloud-Request", "1"), ("X-TrainCloud-Portal", portal)]
    login = Request(base + "/api/auth/login", json.dumps({"email": email, "password": password}).encode(),
                    {"Content-Type": "application/json"})
    with opener.open(login, timeout=15) as response:
        cookie = SimpleCookie(response.headers["Set-Cookie"])
    name = f"traincloud_{portal}_session"
    opener.addheaders.append(("Cookie", f"{name}={cookie[name].value}"))
    return opener


def upload_dataset(session, base, rows, name=None):
    """Use the deployment's upload protocol for small JSONL verification datasets."""
    def call(path, data=None, method=None, media="application/json"):
        if isinstance(data, dict):
            data = json.dumps(data).encode()
        request = Request(base + "/api/datasets" + path, data, {"Content-Type": media}, method=method)
        with session.open(request, timeout=60) as response:
            return json.load(response)

    raw = "\n".join(map(json.dumps, rows)).encode()
    if not call("/uploads")["hdfs"]:
        query = "?" + urlencode({"name": name}) if name else ""
        return call(query, raw, media="application/x-ndjson")

    size = 4 * 1024**2
    chunks = [raw[i:i + size] for i in range(0, len(raw), size)]
    digests = [sha256(part).hexdigest() for part in chunks]
    upload = call("/uploads", {"draft": {"name": name}, "filename": "verification.jsonl", "size": len(raw),
                               "fingerprint": sha256("".join(digests).encode()).hexdigest()})
    path = "/uploads/" + upload["id"]
    for index, (chunk, digest) in enumerate(zip(chunks, digests)):
        call(f"{path}/parts/{index}?digest={digest}", chunk, "PUT", "application/octet-stream")
    call(path + "/complete", method="POST")
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        status = call(path)
        if status["state"] == "saved":
            return status["result"]
        if status["state"] in ("failed", "invalid"):
            raise RuntimeError(status["error"])
        time.sleep(0.5)
    raise TimeoutError("Dataset upload has not completed")
