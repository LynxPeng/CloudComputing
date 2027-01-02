"""Run backend tests against an isolated API and PostgreSQL schema."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from contextlib import contextmanager
from unittest.mock import patch
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.types.json import Jsonb
from altcha import v2 as altcha
import httpx
import uvicorn

from collection import build_collection, operations

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE.parent))

from verify_session import session_opener, upload_dataset

from traincloud import catalog, infrastructure
from traincloud.api import app
from traincloud.artifacts import run_directory, write_json


@contextmanager
def isolated_database():
    url = os.environ.get("TRAINCLOUD_TEST_DATABASE_URL")
    options = conninfo_to_dict(url) if url else {}
    if (options.get("host") not in {"localhost", "127.0.0.1", "::1"}
            or options.get("hostaddr", os.getenv("PGHOSTADDR")) not in {None, "127.0.0.1", "::1"}
            or "service" in options or os.getenv("PGSERVICE")):
        raise SystemExit("Set TRAINCLOUD_TEST_DATABASE_URL to a local test PostgreSQL database")
    schema = "functional_" + uuid4().hex
    with psycopg.connect(url, autocommit=True) as conn:
        conn.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        try:
            yield make_conninfo(url, options=f"-c search_path={schema}")
        finally:
            conn.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))


@contextmanager
def serve(root, dsn, successful, port=0):
    # All team scenarios bind the same loopback port. Reuse it across
    # successive servers on POSIX while earlier connections are in TIME_WAIT.
    with socket.create_server(("127.0.0.1", port)) as sock:
        origin = f"http://127.0.0.1:{sock.getsockname()[1]}"

        def receive_mail(message):
            address = str(message["To"])
            if address not in {"signup@example.org", "changed@example.org", "alice-new@example.org"}:
                raise ValueError("Unexpected test mailbox")
            link = re.search(re.escape(origin) + r"/#(?:activate|confirm-email)=[\w-]+", message.get_content())
            if not link:
                raise ValueError("Missing local confirmation link")
            path = root / address
            path.with_suffix(".tmp").write_text(link[0], encoding="utf8")
            path.with_suffix(".tmp").replace(path)

        settings = dict(DATABASE_URL=dsn, ARTIFACT_ROOT=str(root), AUTH_COOKIE_SECURE="false", WEBHDFS_ENABLED="false",
                        AUTH_PUBLIC_ORIGIN=origin, ALLOW_PYTHON_REWARDS="true", ALLOW_PYTHON_METRICS="true",
                        HF_HUB_OFFLINE="1",
                        ALTCHA_HMAC_KEY=secrets.token_urlsafe(32), SMTP_HOST="mail.invalid",
                        SMTP_PORT="465", SMTP_FROM="sender@example.org", SMTP_USER="")
        with patch.dict(os.environ, settings), patch("traincloud.registration.smtplib.SMTP_SSL") as smtp, \
                patch.object(infrastructure.config, "load_incluster_config", side_effect=infrastructure.ConfigException):
            smtp.return_value.__enter__.return_value.send_message.side_effect = receive_mail

            async def record_success(scope, receive, send):
                async def record(message):
                    if (message["type"] == "http.response.start" and 200 <= message["status"] < 300
                            and "route" in scope):
                        successful.add((scope["method"], scope["route"].path))
                    await send(message)

                await app(scope, receive, record)

            server = uvicorn.Server(uvicorn.Config(record_success, access_log=False, log_level="warning"))
            thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
            thread.start()
            try:
                for _ in range(300):
                    if server.started:
                        break
                    if not thread.is_alive():
                        raise RuntimeError("FastAPI startup failed")
                    time.sleep(.1)
                else:
                    raise TimeoutError("FastAPI startup timed out")
                yield origin
            finally:
                server.should_exit = True
                thread.join(timeout=10)


def fixtures(root, password):
    store, db = app.state.accounts, app.state.database
    users = {name: store.create(name, password, "admin" if name == "admin" else "user", name + "@example.org")
             for name in ("alice", "bob", "admin")}
    with db.connect() as conn:
        def version(owner, kind, fmt, name):
            key = uuid4()
            path = root / str(key)
            if kind == "report":
                path.write_text('{"accuracy":0.75}', encoding="utf8")
            else:
                path.mkdir()
                if kind == "model":
                    for filename in ("config.json", "tokenizer.json", "model.safetensors", "optimizer.pt"):
                        (path / filename).write_bytes(b"{}")
            catalog.add_version(conn, asset_id=key, version_id=key, owner_id=owner.id, kind=kind,
                                name=name, format=fmt, path=str(key))
            return key

        def training(owner, model, dataset, status):
            key = db.insert_task(conn, experiment_id=None, owner_id=owner.id, stage="sft", config={"steps": 10},
                                 inputs={"model": model, "dataset": dataset}, upstream={}, output_asset_id=None,
                                 resources={"cpu_cores": 1, "memory_mib": 2048, "disk_mib": 1024, "gpu_resource": None})["id"]
            result = {"export": "sample.tar.gz"} if status == "succeeded" else {}
            conn.execute("UPDATE run SET status=%s, result=%s WHERE id=%s", (status, Jsonb(result), key))
            folder = run_directory(root, key, 1)
            folder.mkdir(parents=True)
            (folder / "worker.log").write_text("fixture: epoch 1\n", encoding="utf8")
            (folder / "metrics.jsonl").write_text('{"step":1,"loss":2.5}\n{"step":2,"loss":1.5}\n', encoding="utf8")
            args = dict(max_steps=10, optim="adamw_torch", lr_scheduler_type="linear",
                        per_device_train_batch_size=1, gradient_accumulation_steps=2)
            (folder / "effective-training-config.json").write_text(
                json.dumps({"trainer_arguments": args}), encoding="utf8")
            return key

        def completed_run(user):
            model = version(user, "model", "model", "Small base")
            dataset = version(user, "dataset", "prepared_dataset", "Prepared examples")
            report = version(user, "report", "report", "Evaluation sample")
            run = training(user, model, dataset, "succeeded")
            snapshot = run_directory(root, run, 1) / "published-checkpoints" / "checkpoint-3"
            write_json(snapshot / "commit.json", {"step": 3, "objective": "causal_lm", "training_method": "full"})
            for filename in ("config.json", "tokenizer.json", "model.safetensors", "optimizer.pt",
                             "scheduler.pt", "trainer_state.json", "rng_state.pth"):
                (snapshot / filename).write_bytes(b"{}")
            write_json(snapshot / "trainer_state.json", {"global_step": 3})
            catalog.register_checkpoints(conn, root, db._scoped_run(conn, run, user.id))
            checkpoint = catalog.task_outputs(conn, run)[0]["id"]
            return model, dataset, report, run, checkpoint

        model, dataset, report, run, checkpoint = completed_run(users["alice"])
        failed = [training(users["alice"], model, dataset, "failed") for _ in range(2)]
    with tarfile.open(root / "sample.tar.gz", "w:gz") as archive:
        for filename in ("config.json", "tokenizer.json", "model.safetensors"):
            archive.add(root / str(model) / filename, arcname="model/" + filename)
    return dict(model=str(model), dataset=str(dataset), report=str(report), run=str(run),
                checkpoint=str(checkpoint), failed=failed)


def apifox(root, origin, password, data, env):
    contract = json.loads((ROOT / "reference/TrainCloud.openapi.json").read_text(encoding="utf8"))
    collection = build_collection(origin, password, data, contract, app.openapi())
    path = root / "traincloud.apifox-cli.json"
    path.write_text(json.dumps(collection), encoding="utf8")
    result = subprocess.run(["node", "node_modules/apifox-cli/bin/cli.js", "run", str(path),
                             "--reporters", "cli,json", "--out-dir", str(root), "--out-file", "result",
                             "--ignore-redirects", "--lang", "en"], cwd=HERE, env=env, timeout=240)
    report = json.loads((root / "result.json").read_text(encoding="utf8"))["run"]
    stats = report["stats"]
    steps = collection["item"][0]["item"]
    assertions = sum(line.startswith("pm.test(") for step in steps for line in step["event"][0]["script"]["exec"])
    if (result.returncode or report["failures"] or stats["requests"]["total"] != len(steps)
            or stats["requests"]["failed"] or stats["assertions"]["failed"]
            or stats["assertions"]["total"] != assertions):
        raise SystemExit("Apifox regression failed or incomplete")


def check_gallery_parts(admin, session, origin):
    raw = b'{"text":"sample"}'
    digest = sha256(raw).hexdigest()
    files = {}

    def write(data, path, size):
        files[path] = data if isinstance(data, bytes) else b"".join(data)
        assert len(files[path]) == size

    def operation(path, op, *args, **kwargs):
        if op == "GETFILESTATUS" and path.startswith("/traincloud/private/") and path.count("/") == 3:
            return {"FileStatus":{"owner":"tc"+path.split("/")[-1].replace("-",""),"type":"DIRECTORY","permission":"700"}}
        return {"boolean":True}

    with patch.dict(os.environ, WEBHDFS_ENABLED="true"), patch("traincloud.hdfs.publish", side_effect=write), \
            patch("traincloud.hdfs.chunks", side_effect=lambda path,*args: [files[path]]), \
            patch("traincloud.hdfs.operation", side_effect=operation):
        url = "/api/admin/gallery/uploads"
        body = dict(filename="example.jsonl",size=len(raw),fingerprint=sha256(digest.encode()).hexdigest(),
                    draft=dict(kind="dataset",name="demo",description="test",language="en",category="raw"))
        uid = admin.post(url,json=body).raise_for_status().json()["id"]
        path = url+"/"+uid
        admin.put(path+"/parts/0?digest="+digest,content=raw,
                  headers={"Content-Type":"application/octet-stream"}).raise_for_status()
        admin.post(path+"/complete").raise_for_status()
        for _ in range(50):
            if admin.get(path).raise_for_status().json()["state"] == "ready":
                break
            time.sleep(.1)
        else:
            raise AssertionError("Gallery upload was not verified")
        admin.delete(path).raise_for_status()
        url = "/api/datasets/uploads"
        body["draft"] = {"name":"private"}
        uid = admin.post(url,json=body).raise_for_status().json()["id"]
        assert admin.get(url).raise_for_status().json()["uploads"][0]["id"] == uid
        admin.delete(url+"/"+uid).raise_for_status()
        result = upload_dataset(session, origin, [{"text":"personal"}])
        assert result["storage"] == "hdfs" and result["version_id"]


def check_stream(client, run):
    """Check the SSE wire format and Last-Event-ID against a processed fixture."""
    with app.state.database.connect() as conn:
        conn.execute("INSERT INTO stream_cursor(run_id,attempt,done) VALUES (%s,1,true)", (run,))
        ids = []
        for kind, payload in (("metric", {"step": 1, "loss": 2.5}), ("end", {"status": "succeeded"})):
            event = conn.execute(
                "INSERT INTO stream_outbox(run_id,attempt,kind,payload) VALUES (%s,1,%s,%s) RETURNING id",
                (run, kind, Jsonb(payload))).fetchone()["id"]
            ids.append(event)
            conn.execute("INSERT INTO stream_result(id,analysis) VALUES (%s,'{}')", (event,))
    url = f"/api/tasks/{run}/stream?attempt=1&once=true"
    with patch.dict(os.environ, STREAM_ENABLED="true"):
        response = client.get(url).raise_for_status()
        replay = client.get(url, headers={"Last-Event-ID": str(ids[0])}).raise_for_status()
    if ("text/event-stream" not in response.headers["content-type"] or "event: metric" not in response.text
            or "event: metric" in replay.text or f"id: {ids[1]}\nevent: end" not in replay.text):
        raise RuntimeError("Invalid SSE replay")
    print("SSE metric and Last-Event-ID replay passed", flush=True)


def registration_and_upload(root, origin, password, run):
    """Exercise one-time values and binary data without putting them into a shared case."""
    with httpx.Client(base_url=origin, headers={"X-TrainCloud-Request": "1", "X-TrainCloud-Portal": "user"}, trust_env=False) as client:
        def post(path, status, **kwargs):
            response = client.post("/api/" + path, **kwargs)
            if response.status_code != status:
                raise RuntimeError(f"{path}: expected {status}, received {response.status_code}")
            return response

        def token(name):
            return (root / (name + "@example.org")).read_text(encoding="utf8").split("=")[1]

        challenge = client.get("/api/auth/registration-challenge").raise_for_status().json()
        challenge = altcha.Challenge.from_dict(challenge)
        proof = altcha.Payload(challenge, altcha.solve_challenge(challenge)).to_base64()
        email = {"email": "signup@example.org"}
        post("auth/register", 422, json={**email, "password": password[:8], "captcha_token": proof})
        post("auth/register", 204, json={**email, "password": password[:9], "captcha_token": proof})
        old = token("signup")
        post("auth/resend", 429, json=email)
        # Move only the fixture's send time past the cooldown in this private schema.
        from traincloud.accounts import token_digest
        with app.state.database.connect() as conn:
            conn.execute("UPDATE auth_mail_send SET sent_at = sent_at - interval '61 seconds' WHERE recipient_hash=%s",
                         (token_digest(email["email"]),))
        post("auth/resend", 204, json=email)
        post("auth/activate", 410, json={"token": old})
        post("auth/activate", 201, json={"token": token("signup")})
        post("auth/login", 200, json={**email, "password": password[:9]})
        changed = {"email": "changed@example.org"}
        post("auth/email", 204, json={**changed, "current_password": password[:9]})
        post("auth/confirm-email", 204, json={"token": token("changed")})
        post("auth/login", 200, json={**changed, "password": password[:9]})
        bill = client.get("/api/billing").raise_for_status().json()
        with httpx.Client(base_url=origin, headers={"X-TrainCloud-Request": "1", "X-TrainCloud-Portal": "admin"}, trust_env=False) as admin:
            admin.post("/api/auth/login", json={"email": "admin@example.org", "password": password}).raise_for_status()
            admin.post("/api/evaluation/metrics", json={"source": "def metric(**kwargs): return 1"}).raise_for_status()
            admin.put("/api/admin/tenants/" + bill["id"], json={"enabled": True, "policy": bill["policy"]}).raise_for_status()
            check_stream(admin, run)
            with patch.dict(os.environ, SMOKE_EMAIL=changed["email"], SMOKE_PASSWORD=password[:9], SMOKE_PORTAL="user"):
                session = session_opener(origin)
            assert upload_dataset(session, origin, [{"text":"shared"}])["version_id"]
            check_gallery_parts(admin, session, origin)
            assert len(admin.get("/api/admin/gallery").raise_for_status().json()["items"]) >= 6
            template = admin.post("/api/admin/gallery", json={"kind":"architecture", "name":"验收",
                "description":"测试", "recipe":{"engine":"bert"}}).raise_for_status().json()
            assert not template["published"]
            assert admin.post("/api/admin/gallery/" + template["id"] + "/publication",
                json={"published":True, "version":1}).raise_for_status().json()["published"]
            assert len(admin.get("/api/admin/components").raise_for_status().json()["items"]) == 6
            action = admin.post("/api/admin/components/actions", json={"request_id": str(uuid4()),
                "component": "postgres", "action": "inspect", "confirmation": "PostgreSQL",
                "expected": "database", "reason": "接口验收"}).raise_for_status().json()
            assert action["state"] == "succeeded"
        examples = client.get("/api/examples").raise_for_status().json()
        gallery = client.get("/api/gallery").raise_for_status().json()
        raw = next(item for item in gallery["sources"] if item["id"] == "calendar-zh")
        assert client.post("/api/gallery/calendar-zh/use", params={"revision": raw["revision"]}).raise_for_status().json()["id"]
        dataset = next(item for item in examples if item["id"] == "tiny-shakespeare")
        selected = post("examples/tiny-shakespeare/use", 200, params={"revision": dataset["revision"]}).json()
        version = client.get("/api/asset-versions/" + selected["id"]).raise_for_status().json()
        if version["format"] != "prepared_dataset" or version["metadata"]["source"]["revision"] != dataset["revision"]:
            raise RuntimeError("Example dataset version mismatch")
        queue = post("experiments", 201, json={"name": "Grid"}).json()
        path = "experiments/" + queue["id"]
        task = {"stage": "prepare-model", "inputs": {"dataset": selected["id"]}}
        pair = post(path + "/batch", 202, json={"tasks": [task, task]}).json()["tasks"]
        item = "/api/" + path + "/tasks/" + pair[1]["id"]
        client.put(item, json=task).raise_for_status()
        client.delete(item).raise_for_status()
        assert post(path + "/start", 202, json={"revision": 4}).json()["task_count"] == 1
        client.get("/api/container-capacity").raise_for_status()
        uploaded = post("models", 201, headers={"Content-Type": "application/gzip"},
                        content=(root / "sample.tar.gz").read_bytes()).json()
        version = uploaded["version_id"]
        row = client.get(f"/api/asset-versions/{version}").raise_for_status().json()
        if row["format"] != "model" or row["id"] != version:
            raise RuntimeError("Uploaded version was not registered as a model")
        print("Registration, resend, activation, email confirmation and model upload passed", flush=True)


# Scenario IDs in CloudComputing/main, with the minimum expected request count.
SCENARIOS = {9186891: 8, 9186889: 14, 9186890: 22, 9186892: 22, 9186893: 11,
             9186896: 8, 9186897: 10, 9186898: 10}
ENVIRONMENT = "51204095"  # 手动转发 API, loopback only


def cloud_scenario(scenario, root, origin, password, data, env):
    project = json.loads((ROOT / ".apifox/settings.json").read_text(encoding="utf8"))["projectId"]
    if project != 9165743:
        raise SystemExit("Unexpected project for the configured Apifox scenarios")
    cli = ["node", "node_modules/apifox-cli/bin/cli.js"]
    options = ["--project", str(project), "--branch", "main"]
    deployment = subprocess.run(cli + ["environment", "get", ENVIRONMENT] + options,
                                cwd=HERE, env=env, capture_output=True, check=True, timeout=45)
    urls = json.loads(deployment.stdout)["data"]["baseUrls"]
    if not urls or set(urls.values()) != {origin}:
        raise SystemExit("Refusing to run against a non-local Apifox environment")
    variables = {"tc_" + k: v for k, v in data.items() if k != "failed"}
    variables.update(tc_failed_run=data["failed"][0], tc_failed_task=data["failed"][1],
                     tc_email="alice@example.org", tc_other_email="bob@example.org", tc_admin_email="admin@example.org",
                     tc_signup_email="signup@example.org", tc_create_email="created@example.org",
                     tc_change_email="alice-new@example.org", tc_password=password, tc_new_password=password + "2",
                     tc_admin_password=password, tc_other_password=password)
    args = [arg for k, v in variables.items() for arg in ("--env-var", f"{k}={v}")]
    result = subprocess.run(cli + ["test-scenario", "run", str(scenario)] + options +
                            ["--environment", ENVIRONMENT, "--reporters", "cli,json", "--out-dir", str(root),
                             "--out-file", "scenario", "--ignore-redirects"] + args, cwd=HERE, env=env, timeout=240)
    report = json.loads((root / "scenario.json").read_text(encoding="utf8"))["run"]
    stats = report["stats"]
    count = stats["requests"]["total"]
    if (result.returncode or report["failures"] or stats["requests"]["failed"] or stats["assertions"]["failed"]
            or count < SCENARIOS[scenario] or stats["assertions"]["total"] < count):
        raise SystemExit(f"Apifox scenario {scenario} failed or incomplete")
    print(f"Scenario {scenario}: {count} requests, {stats['assertions']['total']} assertions", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cloud", action="store_true", help="Run the team's Apifox scenarios using the logged-in CLI")
    args = parser.parse_args()
    env = {k: v for k, v in os.environ.items() if not k.lower().endswith("_proxy") and
           k not in {"DATABASE_URL", "TRAINCLOUD_TEST_DATABASE_URL", "SMTP_PASSWORD", "APIFOX_ACCESS_TOKEN",
                     "PGPASSWORD", "NO_COLOR"}}
    env.update(NO_PROXY="localhost,127.0.0.1", no_proxy="localhost,127.0.0.1")
    successful = set()
    for scenario in (SCENARIOS if args.cloud else [None]):
        password = secrets.token_urlsafe(24)
        with tempfile.TemporaryDirectory() as directory, isolated_database() as dsn:
            root = Path(directory)
            with serve(root, dsn, successful, port=8000 if scenario else 0) as origin:
                data = fixtures(root, password)
                if scenario:
                    cloud_scenario(scenario, root, origin, password, data, env)
                else:
                    apifox(root, origin, password, data, env)
                if not scenario or scenario == 9186891:
                    registration_and_upload(root, origin, password, data["run"])
    expected = operations(app.openapi()).keys()
    if missing := expected - successful:
        raise SystemExit(f"No successful HTTP response for: {sorted(missing)}")
    print(f"Verified 2xx responses for all {len(expected)} operations")


if __name__ == "__main__":
    main()
