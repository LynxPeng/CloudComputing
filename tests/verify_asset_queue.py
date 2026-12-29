"""Verify queue dependencies and live checkpoint forks on a deployed GPU cluster."""

import json
import sys
import time
from urllib.request import Request

from verify_session import session_opener, upload_dataset


def verify(base):
    session = session_opener(base)

    def call(path, data=None):
        headers = {"Content-Type": "application/json"}
        if data is not None:
            data = json.dumps(data).encode()
        with session.open(Request(base + "/api" + path, data, headers), timeout=15) as result:
            return json.load(result)

    def queue(name):
        return call("/experiments", {"name": name})["id"]

    def submit(stage, inputs=None, config=None, experiment=None, **other):
        path = f"/experiments/{experiment}/tasks" if experiment else "/tasks"
        return call(path, {"stage": stage, "inputs": inputs or {}, "config": config or {}, **other})["id"]

    def task(task_id):
        return call(f"/tasks/{task_id}")

    def wait(task_id, condition, seconds=420):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            row = task(task_id)
            if row["status"] in {"failed", "canceled", "blocked"}:
                raise RuntimeError(f"Task {task_id} ended: {row}")
            value = condition(row)
            if value:
                return value
            time.sleep(2)
        raise TimeoutError(f"Task {task_id} did not reach the expected state: {row}")

    def output(task_id, format):
        return wait(task_id, lambda row: next((item for item in row["outputs"] if item["format"] == format), None)
                    if row["status"] == "succeeded" else None)

    data = [{"text": f"Example {i} studies small language models and their inputs.",
             "prompt": f"Give the example number {i}.", "completion": str(i)} for i in range(32)]
    raw = upload_dataset(session, base, data, "Checkpoint fork corpus")["version_id"]
    original_queue = queue("Assets: original queue")
    split_options = {"fields": {"text": "text", "prompt": "prompt", "completion": "completion"},
                     "validation_fraction": .125, "test_fraction": .125}
    prepared = submit("prepare-data", {"source": raw}, split_options, original_queue)
    vocab = submit("prepare-model", {"dataset": {"task_id": prepared}}, {
        "shape": {"n_layer": 1, "n_embd": 32, "n_head": 2, "n_positions": 64},
        "vocab_size": 300, "sequence_length": 64,
    }, original_queue)
    source = submit("pretrain", {"model": {"task_id": vocab}, "dataset": {"task_id": prepared}},
                    {"steps": 900, "save_steps": 100, "sequence_length": 64}, original_queue)
    queued = submit("prepare-data", {"source": raw}, split_options, original_queue)
    assert all(t["status"] == "draft" for t in call(f"/experiments/{original_queue}")["tasks"])
    call(f"/experiments/{original_queue}/start", {"max_parallelism": 2})
    print(json.dumps({"experiment": original_queue, "source": source, "queued": queued}), flush=True)

    def live_checkpoint(row):
        if row["status"] == "succeeded":
            raise AssertionError("The source completed before a live checkpoint was visible")
        return next((v for v in row["outputs"] if v["format"] == "checkpoint"), None) if row["status"] == "running" else None

    checkpoint = wait(source, live_checkpoint)
    assert task(queued)["status"] in {"submitted", "pending", "running", "succeeded"}, task(queued)
    dataset = output(prepared, "prepared_dataset")["id"]
    resume = submit("pretrain", experiment=queue("Assets: resume branch"), resume_checkpoint_id=checkpoint["id"])
    sft = submit("sft", {"model": checkpoint["id"], "dataset": dataset}, {"steps": 4, "save_steps": 2},
                 queue("Assets: weights branch"))
    for branch in (resume, sft):
        call(f"/experiments/{task(branch)['experiment_id']}/start", {})
    print(json.dumps({"shared_checkpoint": checkpoint["id"], "step": checkpoint["step"], "resume": resume,
                      "weights_branch": sft}), flush=True)

    source_model = output(source, "model")
    resume_model = output(resume, "model")
    weights_model = output(sft, "model")
    first = task(resume)["result"]["first_step"]
    assert first == checkpoint["step"] + 1, (checkpoint, first)
    assert task(sft)["result"]["first_step"] == 1
    output(queued, "prepared_dataset")
    compare = submit("evaluate", {"model": resume_model["id"], "baseline": weights_model["id"], "dataset": dataset})
    report = output(compare, "report")
    lineage = call(f"/asset-versions/{checkpoint['id']}")
    assert lineage["source_run_id"] == source
    assert {row["id"] for row in lineage["consumers"]} >= {resume, sft}
    assert task(resume)["inputs"]["dataset"]["id"] == task(sft)["inputs"]["dataset"]["id"] == dataset
    assert call(f"/asset-versions/{resume_model['id']}")["producer_inputs"]["resume"]["id"] == checkpoint["id"]
    assert task(compare)["result"]["baseline"]["metrics"]["scored_tokens"] > 0
    print(json.dumps({"source_model": source_model["id"], "resume_model": resume_model["id"],
                      "weights_model": weights_model["id"], "resume_first_step": first, "report": report["id"],
                      "shared_dataset": dataset, "lineage_consumers": lineage["consumers"]}), flush=True)


if __name__ == "__main__":
    verify((sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8080").rstrip("/"))
