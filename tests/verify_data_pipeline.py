"""Run against a deployed API and an active Kubernetes controller."""

import json
import sys
import time
from urllib.request import Request

from verify_session import session_opener


def main():
    arguments = [value for value in sys.argv[1:] if value != "--model"]
    verify_model = "--model" in sys.argv[1:]
    base_url = (arguments[0] if arguments else "http://127.0.0.1:8000").rstrip("/")
    session = session_opener(base_url)

    def call(path, data=None, content_type="application/json"):
        request = Request(base_url + path, data=data, headers={"Content-Type": content_type})
        with session.open(request, timeout=10) as response:
            return json.load(response)

    assert call("/healthz") == {"status": "ok"}
    rows = [" Alpha ", "Alpha", "Beta", "Gamma", "Delta", ""]
    raw = "\n".join(json.dumps({"source": item}) for item in rows).encode()
    asset = call("/api/datasets", raw, content_type="application/x-ndjson")
    experiment = {
        "name": "Data Job verification",
        "tasks": [{"stage": "prepare-data", "inputs": {"source": asset["version_id"]}, "config": {
            "fields": {"text": "source"},
            "validation_fraction": 0.25, "test_fraction": 0.25, "seed": 7,
        }}],
    }
    if verify_model:
        experiment["tasks"].append({"stage": "prepare-model", "inputs": {"dataset": {"task_index": 0}}, "config": {
            "gpt2": {"n_layer": 2, "n_embd": 128, "n_head": 4, "n_positions": 64},
            "vocab_size": 512,
        }})
    created = call("/api/experiments", json.dumps(experiment).encode())
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        runs = call("/api/experiments/" + created["id"])["tasks"]
        if all(item["status"] == "succeeded" for item in runs):
            break
        if any(item["status"] in {"failed", "canceled", "blocked"} for item in runs):
            raise RuntimeError(runs)
        time.sleep(2)
    else:
        raise TimeoutError(f"Preparation Jobs did not finish: {runs}")
    run = runs[0]
    assert run["job_uid"], run
    assert run["result"]["counts"] == {"train": 2, "validation": 1, "test": 1}, run
    assert run["result"]["removed"] == {"empty": 1, "duplicates": 1}, run
    assert run["result"]["source_sha256"] == asset["sha256"], run
    if verify_model:
        model = runs[1]
        assert model["job_uid"] and model["job_uid"] != run["job_uid"], model
        assert model["result"]["architecture"] == "gpt2", model
        assert model["result"]["context_length"] == 64, model
        assert 260 <= model["result"]["vocab_size"] <= 512, model
    print(json.dumps({"experiment": created["id"], "task": run["id"], "job_uid": run["job_uid"],
                      "status": run["status"], "result": run["result"],
                      "model": runs[1]["result"] if verify_model else None}))


if __name__ == "__main__":
    main()
