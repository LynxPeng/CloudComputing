"""Build native Apifox CLI steps. Resolve every request against the versioned API contract."""
import json
import re


def operations(spec):
    return {(method.upper(), path): op for path, methods in spec["paths"].items()
            for method, op in methods.items() if method in {"get", "post", "patch", "put", "delete", "head", "options"}}


def check_contract(contract, live):
    expected, actual = operations(contract), operations(live)
    if expected.keys() != actual.keys():
        raise ValueError(f"Apifox / FastAPI operation mismatch: {expected.keys() ^ actual.keys()}")
    sessions = {"TrainCloudUserSession": "traincloud_user_session",
                "TrainCloudAdminSession": "traincloud_admin_session"}
    if set(contract["components"]["securitySchemes"]) != sessions.keys():
        raise ValueError("Unexpected session types in the Apifox contract")
    for name, cookie in sessions.items():
        session = contract["components"]["securitySchemes"][name]
        if session["in"] != "cookie" or session["name"] != cookie:
            raise ValueError(f"Incorrect session cookie in the Apifox contract: {name}")

    if contract.get("security") != [{name: []} for name in sessions]:
        raise ValueError("Missing default Cookie authentication in the Apifox contract")
    if not contract.get("servers") or contract["servers"][0]["url"] != "http://127.0.0.1:8000":
        raise ValueError("The default server must point to the local test API")

    def params(item):
        # The maintained spec enriches FastAPI parameter descriptions.
        return [{k: v for k, v in p.items() if k != "description"}
                for p in item.get("parameters", []) if p["name"] != "X-TrainCloud-Request"]

    public = {"/healthz", "/api/auth/login", "/api/auth/logout", "/api/auth/registration-challenge",
              "/api/auth/register", "/api/auth/resend", "/api/auth/activate", "/api/auth/confirm-email"}
    for key, op in actual.items():
        doc = expected[key]
        expected_security = [] if key[1] in public else contract["security"]
        if doc.get("security", contract["security"]) != expected_security:
            raise ValueError(f"Unexpected authentication in the Apifox contract: {key}")
        if not doc.get("description") or any(not p.get("description") for p in doc.get("parameters", [])):
            raise ValueError(f"Missing operation or parameter documentation: {key}")
        # FastAPI omits the write guard and binary upload formats from its generated spec.
        if key[0] != "GET" and not any(p["in"] == "header" and p["name"] == "X-TrainCloud-Request"
                                       and p.get("required") for p in doc.get("parameters", [])):
            raise ValueError(f"Missing write guard in the Apifox contract: {key}")
        if params(op) != params(doc) or ("requestBody" in op and op["requestBody"] != doc.get("requestBody")):
            raise ValueError(f"Request contract mismatch: {key}")
        for code, response in op["responses"].items():
            schema = response.get("content", {}).get("application/json", {}).get("schema")
            documented = doc["responses"].get(code, {}).get("content", {}).get("application/json", {})
            if code.startswith("2") and (code not in doc["responses"] or schema and schema != documented.get("schema")):
                raise ValueError(f"Response contract mismatch: {key} {code}")
    for name, schema in live["components"]["schemas"].items():
        if contract["components"]["schemas"].get(name) != schema:
            raise ValueError(f"Apifox / FastAPI schema mismatch: {name}")
    return expected


def build_collection(origin, password, data, contract, live):
    operations_by_path = check_contract(contract, live)
    steps, covered = [], set()
    active_portal = "user"

    def request(method, url, status=200, check=None, body=None, *, save=None, portal=None,
                content_type="application/json", guard=True):
        path = url.split("?")[0]
        matches = [key for key in operations_by_path if key[0] == method
                   and re.fullmatch(re.sub(r"{\w+}", "[^/]+", key[1]), path)]
        if len(matches) != 1:
            raise ValueError(f"Unknown or ambiguous Apifox operation: {method} {url}")
        key, = matches
        doc = operations_by_path[key]
        if body is not None and content_type not in doc["requestBody"]["content"]:
            raise ValueError(f"Undocumented request type: {key} {content_type}")
        if status < 300 and str(status) not in doc["responses"]:
            raise ValueError(f"Undocumented success status: {key} {status}")
        covered.add(key)
        headers = {}
        if guard and method != "GET":
            headers["X-TrainCloud-Request"] = "1"
        headers["X-TrainCloud-Portal"] = portal or active_portal
        req = {"method": method, "url": origin + url}
        if body is not None:
            headers["Content-Type"] = content_type
            req["body"] = {"mode": "raw", "raw": body if isinstance(body, str) else json.dumps(body)}
        req["header"] = [{"key": k, "value": v} for k, v in headers.items()]
        script = [f"pm.test('HTTP {status}', () => pm.response.to.have.status({status}));"]
        if check or save:
            script.append("pm.test('response', () => {")
            if status != 204 and not url.endswith("/export"):
                script.append("const b = pm.response.json();")
            if check:
                script.append(f"pm.expect({check}).to.equal(true);")
            if save:
                name, field = save
                script.append(f"pm.expect(b.{field}).to.be.a('string').and.not.empty;")
                script.append(f"pm.environment.set('{name}', b.{field});")
            script.append("});")
        number = len(steps) + 1
        steps.append({"name": f"{method} {url} → {status}", "request": req,
                      "metaInfo": {"type": "http", "id": str(number), "number": number},
                      "event": [{"listen": "test", "script": {"type": "text/javascript", "exec": script}}]})

    def get(url, check, **kwargs):
        request("GET", "/api/" + url, check=check, **kwargs)

    def post(url, body, status, check=None, **kwargs):
        request("POST", "/api/" + url, status, check, body, **kwargs)

    def credentials(name):
        return {"email": name + "@example.org", "password": password}

    def login(name):
        nonlocal active_portal
        role = "admin" if name == "admin" else "user"
        post("auth/login", credentials(name), 200, f"b.role === '{role}' && b.username === '{name}'", portal=role)
        active_portal = role

    request("GET", "/healthz", check="b.status === 'ok'")
    request("GET", "/api/auth/me", 401)
    get("auth/registration-challenge", "!!b.parameters.nonce && b.parameters.cost > 0")
    post("auth/register", {**credentials("signup"), "captcha_token": "invalid"}, 400)
    post("auth/resend", {"email": "signup@example.org"}, 410)
    for action in ("activate", "confirm-email"):
        post("auth/" + action, {"token": "x" * 43}, 410)
    post("auth/login", credentials("alice"), 403, guard=False)
    post("auth/login", credentials("alice"), 403, portal="admin")
    login("alice")
    get("billing", "b.total === 0 && b.policy.max_tasks > 0", save=("tenant", "id"))
    request("PUT", "/api/admin/tenants/{{tenant}}", 403, body={"enabled": True, "policy": {}})
    get("auth/me", "b.email === 'alice@example.org' && !('password' in b)")
    request("GET", "/api/auth/me", 401, portal="admin")
    login("admin")
    request("PUT", "/api/admin/tenants/{{tenant}}", 204, body={"enabled": True, "policy": {"max_tasks": 3}})
    get("billing?tenant_id={{tenant}}", "b.policy.max_tasks === 3")
    get("auth/me", "b.role === 'user'", portal="user")
    get("auth/me", "b.role === 'admin'")
    post("auth/logout", None, 204)
    request("GET", "/api/auth/me", 401)
    active_portal = "user"
    get("auth/me", "b.role === 'user'")
    request("PATCH", "/api/auth/me", 403, body={"username": "blocked"}, guard=False)
    request("PATCH", "/api/auth/me", 200, "b.username === 'alice_new'", {"username": "alice_new"})
    post("auth/email", {"email": "alice-new@example.org", "current_password": password}, 204)
    request("GET", "/api/admin/users", 403)
    request("GET", "/api/admin/cluster", 403)
    reward = {"source": "def score(completions, **kwargs):\n    return [1.0 for _ in completions]"}
    post("rewards", reward, 403)
    metric = {"source": "def metric(predictions, references, rows, parameters):\n    return len(predictions)"}
    post("evaluation/metrics", metric, 403)
    get("overview", "b.activity.length === 7 && b.tasks.total === 3 && b.assets.report === 1")

    # Asset IDs are captured from real responses for subsequent queue and ownership checks.
    get("datasets/uploads", "!b.hdfs && !b.uploads.length")
    absent = "/api/datasets/uploads/7db4d70d-f734-4160-8d3b-f78444916ed6"
    post("datasets/uploads", {"filename":"personal.jsonl","fingerprint":"0"*64,"size":1,"draft":{}},503)
    request("GET", absent, 404)
    request("PUT", absent+"/parts/0?digest="+"0"*64,503,body="x",content_type="application/octet-stream")
    request("POST", absent+"/complete",503)
    request("DELETE", absent,503)
    post("datasets?name=examples", '{"text":"one"}' + "\n", 201,
         "b.bytes === 15 && b.version_id === b.asset_id",
         content_type="application/x-ndjson", save=("raw", "version_id"))
    post("models", "invalid", 422, content_type="application/gzip")
    get("assets?kind=dataset", "b.length === 2 && b.every(a => a.kind === 'dataset')")
    request("PATCH", "/api/assets/{{raw}}", 200, "b.name === 'corpus'", {"name": "corpus"})
    get("assets/{{raw}}", "b.name === 'corpus' && b.versions.length === 1")
    get("asset-versions?format=raw_dataset", "b.length === 1 && b[0].name === 'corpus'")
    get("asset-versions/{{raw}}", "b.format === 'raw_dataset' && !('storage_path' in b)")
    checkpoint, run = data["checkpoint"], data["run"]
    post(f"asset-versions/{checkpoint}/promote", {"name": "Branch"}, 201,
         f"b.format === 'model' && b.metadata.promoted_from_version_id === '{checkpoint}'")
    get(f"asset-versions/{data['report']}/download", "b.accuracy === 0.75")
    get("model-lineage", f"b.families.length === 1 && b.root_id === '{data['model']}'"
        f" && b.nodes.some(n => n.id === '{checkpoint}') && b.nodes.some(n => n.relation === 'promotion')")

    get("examples", "b.some(x => x.kind === 'model') && b.some(x => x.kind === 'dataset')",
        save=("example_revision", "find(x => x.id === 'nano-gpt').revision"))
    post("examples/nano-gpt/use?revision={{example_revision}}", None, 200, save=("official_model", "id"))
    get("asset-versions/{{official_model}}", "b.format === 'model' && b.metadata.source.example_id === 'nano-gpt'")
    get("gallery", "b.architectures.some(x => x.id === 'bert')", save=("raw_rev", "sources.find(x => x.id === 'addition').revision"))
    post("gallery/addition/use?revision={{raw_rev}}", None, 200, save=("gallery_id", "id"))
    get("asset-versions/{{gallery_id}}", "b.format === 'raw_dataset' && b.metadata.rows === 100")
    get("container-capacity", "b['prepare-data'].gpu_resource === null && 'capacities' in b.sft")
    post("experiments", {"name": "DAG"}, 201, "b.started_at === null", save=("queue", "id"))
    get("experiments", "b.length === 1 && b[0].name === 'DAG'")
    post("experiments/{{queue}}/tasks", {"stage": "prepare-data", "inputs": {"source": "{{raw}}"}},
         202, "b.position === 0", save=("first", "id"))
    post("experiments/{{queue}}/tasks", {"stage": "prepare-model", "inputs": {"dataset": {"task_id": "{{first}}"}}},
         202, "b.position === 1", save=("second", "id"))
    get("experiments/{{queue}}", "b.tasks.length === 2 && b.tasks[0].status === 'draft' && b.tasks[1].layer === 1")
    post("experiments/{{queue}}/batch", {"tasks": [{"stage":"prepare-data","inputs":{"source":"{{raw}}"}}]},
         202, "b.tasks[0].virtual_output.format === 'prepared_dataset'", save=("extra", "tasks[0].id"))
    request("PUT", "/api/experiments/{{queue}}/tasks/{{extra}}", 200, "b.status === 'draft'",
            {"stage":"prepare-data", "inputs":{"source":"{{raw}}"}, "config":{"seed":12}})
    request("DELETE", "/api/experiments/{{queue}}/tasks/{{first}}", 409)
    request("DELETE", "/api/experiments/{{queue}}/tasks/{{extra}}", 204)
    post("experiments/{{queue}}/start", {"max_parallelism": 2}, 202, "b.task_count === 2 && b.max_parallelism === 2")
    post("experiments/{{queue}}/start", {}, 409)
    get("tasks/{{second}}", "b.status === 'waiting' && b.input_tasks.dataset === pm.environment.get('first')")
    inputs = {"dataset": data["dataset"], "model": data["model"]}
    post("tasks", {"stage": "sft", "inputs": inputs, "config": {"unknown": True}}, 422)
    post("tasks", {"stage": "grpo", "inputs": inputs, "config": {}}, 422)
    post("tasks", {"stage": "grpo", "inputs": inputs,
                   "config": {"rewards": [{"type": "unique_characters", "weight": 0}]}}, 422)
    post("tasks", {"stage": "prepare-data", "inputs": {"source": "{{raw}}"},
                   "config": {"test_fraction": .8, "validation_fraction": .6}}, 422)
    post("tasks", {"stage": "sft", "inputs": {**inputs, "dataset": "{{raw}}"}}, 422)
    post("tasks", {"stage": "sft", "inputs": inputs, "resume_checkpoint_id": checkpoint}, 422)
    resources = {"cpu_cores": 2, "memory_mib": 3584, "disk_mib": 5120}
    post("tasks", {"stage": "sft", "inputs": inputs, "resources": {**resources, "cpu_cores": 1.5}}, 422)
    post("tasks", {"stage": "sft", "inputs": inputs, "resources": resources}, 202,
         "b.status === 'waiting'", save=("task", "id"))
    get("tasks/{{task}}", "b.resources.cpu_cores === 2 && b.resources.disk_mib === 5120")
    post("tasks", {"stage": "sft", "resume_checkpoint_id": checkpoint, "resources": resources},
         202, save=("resumed", "id"))
    get("tasks/{{resumed}}", f"b.inputs.resume.id === '{checkpoint}' && b.config.steps === 10"
        " && b.resources.memory_mib === 3584")
    get("tasks", "b.some(t => t.id === pm.environment.get('task'))")
    stages = ["prepare-data", "prepare-model", "pretrain", "continue-pretrain", "sft", "grpo", "evaluate"]
    for stage in stages[2:6]:
        get("training/config-schema/" + stage, f"b.stage === '{stage}' && b.schema.additionalProperties === false")
    get(f"tasks/{run}/training-config", "b.effective.trainer_arguments.max_steps === 10 && b.requested.steps === 10")
    post("experiments", {"name": "invalid", "tasks": [{"stage": "prepare-model", "inputs": {"dataset": {"task_index": 0}}}]}, 422)
    post("experiments", {
        "name": "seven",
        "tasks": [
            {"stage": "prepare-data", "inputs": {"source": "{{raw}}"}},
            {"stage": "prepare-model", "inputs": {"dataset": {"task_index": 0}}},
            {"stage": "pretrain", "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 1}}},
            {"stage": "continue-pretrain", "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 2}}},
            {"stage": "sft", "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 3}}},
            {"stage": "grpo", "config": {"rewards": [{"type": "unique_characters"}]},
             "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 4}}},
            {"stage": "evaluate", "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 5}, "baseline": {"task_index": 2}}},
        ],
    }, 201, f"b.tasks.map(t => t.stage).join(',') === '{','.join(stages)}'", save=("batch", "id"))
    get("experiments/{{batch}}", f"b.tasks.map(t => t.stage).join(',') === '{','.join(stages)}'")
    for kind, extra in [("model", {}), ("dataset", {"fields": {"prompt": "question"}, "splits": {"train": "train"}})]:
        post("imports/huggingface/" + kind, {"repo_id": "owner/" + kind, **extra}, 202, save=("imp", "id"))
        get("imports/{{imp}}", f"b.stage === 'import-{kind}' && b.progress === null")

    base = f"tasks/{run}/"
    get(base + "metrics?limit=1", "b.metrics.length === 1 && b.metrics[0].loss === 2.5 && b.next_cursor === 1")
    get(base + "metrics?after=1&limit=1", "b.metrics.length === 1 && b.metrics[0].loss === 1.5 && b.next_cursor === 2")
    get(base + "metrics/series?keys=loss", "b.series.loss.count === 2 && 'invalid_metrics' in b")
    get(base + "stream?once=true", None)
    get(base + "observations", "b.log.includes('epoch 1') && !b.log_truncated")
    get(base + "export", "pm.response.headers.get('Content-Type').includes('application/gzip')")
    post(base + "retry", None, 409)
    post(f"tasks/{data['failed'][0]}/retry?resume=false", None, 202, "b.attempt === 2 && !b.resume")
    post("tasks/{{task}}/cancel", None, 202, "b.status === 'canceling'")
    post("tasks/{{resumed}}/cancel", None, 202, "b.status === 'canceling'")
    post("auth/password", {"current_password": password, "password": password + "2"}, 204)
    request("GET", "/api/auth/me", 401)
    post("auth/login", credentials("alice"), 401)
    post("auth/login", {**credentials("alice"), "password": password + "2"}, 200, "b.username === 'alice_new'")
    post("auth/logout", None, 204)
    request("GET", "/api/auth/me", 401)

    login("bob")
    for path in ("assets/{{raw}}", "asset-versions/{{raw}}", "tasks/{{first}}", "experiments/{{queue}}",
                 "experiments/{{batch}}", f"tasks/{run}/export", f"tasks/{run}/metrics"):
        request("GET", "/api/" + path, 404)
    post("tasks", {"stage": "sft", "inputs": inputs}, 404)
    post("tasks/{{first}}/cancel", None, 404)
    post("auth/logout", None, 204)
    login("admin")
    post("admin/users", {**credentials("created"), "username": "created"}, 201, "b.role === 'user'")
    post("admin/users", {**credentials("created"), "username": "duplicate"}, 409)
    get("admin/users", "b.some(u => u.username === 'created') && b.every(u => !('password' in u))")
    get("admin/cluster", "b.status === 'partial' && b.sources.nodes === 'unavailable'")
    get("admin/components", "b.items.length === 6")
    get("admin/gallery", "b.items.length >= 6 && !!b.engines.gpt2")
    # This collection has no HDFS. The isolated HTTP runner also exercises successful writes.
    url = "admin/gallery/uploads"
    missing = "/api/" + url + "/50f21561-02e6-41cd-a438-18a7bfac6d37"
    post(url, {"filename":"raw.jsonl", "fingerprint":"0"*64, "size":1, "draft":{
        "kind":"dataset","name":"raw","language":"zh","category":"demo","description":"demo"}}, 503)
    request("GET", missing, 404)
    request("PUT", missing + "/parts/0?digest="+"0"*64, 503, body="x", content_type="application/octet-stream")
    request("POST", missing + "/complete", 503)
    request("DELETE", missing, 503)
    post("admin/gallery", {"name":"小型实验", "description":"架构测试", "kind":"architecture",
         "recipe":{"engine":"gpt2"}}, 200, "!b.published && b.version === 1", save=("template_id", "id"))
    post("admin/gallery/{{template_id}}/publication", {"published":True, "version":1}, 200, "b.published")
    post("admin/components/actions", {"component": "postgres", "action": "inspect",
         "request_id": "fd524944-678c-44a4-bda1-54104269ef43", "expected": "database",
         "confirmation": "PostgreSQL", "reason": "接口验收"}, 202, "b.state === 'succeeded'")
    post("rewards", reward, 201, "b.functions.includes('score') && b.sha256.length === 64")
    post("rewards", {"source": "x = 1"}, 422)
    post("evaluation/metrics", metric, 201, "b.functions.includes('metric') && b.sha256.length === 64")
    post("evaluation/metrics", {"source": "def("}, 422)
    post("auth/logout", None, 204)
    if missing := operations_by_path.keys() - covered:
        raise ValueError(f"Missing Apifox test steps: {missing}")
    print(f"Apifox: {len(covered)} operations, {len(steps)} requests", flush=True)
    return {"apifoxCli": "1.1",
            "info": {"name": "TrainCloud", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"},
            "item": [{"metaInfo": {"type": "group"}, "name": "Functional regression", "item": steps}]}
