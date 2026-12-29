"""Verify a real workflow, cross-experiment branches and model aliases on a GPU deployment."""

import json
import sys
import time
from urllib.request import Request

from verify_session import session_opener, upload_dataset


def verify(base):
    session = session_opener(base)

    def call(path, body=None, method=None):
        if body is not None:
            body = json.dumps(body).encode()
        headers = {"Content-Type": "application/json"}
        with session.open(Request(base + "/api" + path, body, headers, method=method), timeout=30) as response:
            return json.load(response)

    def wait(task_id):
        deadline = time.monotonic() + 420
        while time.monotonic() < deadline:
            task = call("/tasks/" + task_id)
            if task["status"] == "succeeded":
                print(json.dumps({"stage": task["stage"], "task": task_id,
                                  "versions": len(task["outputs"])}), flush=True)
                return task
            if task["status"] in {"failed", "blocked", "canceled"}:
                raise AssertionError((task_id, task["status"], task["message"]))
            time.sleep(2)
        raise TimeoutError(task_id)

    def output(task, fmt, step=None):
        return next(v for v in task["outputs"] if v["format"] == fmt and v["step"] == step)

    def branch(name, payload):
        queue = call("/experiments", {"name": name})
        task = call(f"/experiments/{queue['id']}/tasks", payload)
        call(f"/experiments/{queue['id']}/start", {})
        return task["id"]

    corpus = [{"text": f"Example {i} studies training data for a language model.",
               "prompt": f"Give the example number {i}.", "completion": str(i)} for i in range(32)]
    raw = upload_dataset(session, base, corpus, "Model tree demo")
    training = {"steps": 2, "save_steps": 2, "sequence_length": 64}
    tasks = [
        {"stage": "prepare-data", "inputs": {"source": raw["version_id"]},
         "config": {"fields": {"text": "text", "prompt": "prompt", "completion": "completion"},
                    "validation_fraction": .125, "test_fraction": .125}},
        {"stage": "prepare-model", "inputs": {"dataset": {"task_index": 0}},
         "config": {"shape": {"n_layer": 1, "n_embd": 32, "n_head": 2, "n_positions": 64},
                    "vocab_size": 300, "sequence_length": 64}},
        {"stage": "pretrain", "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 1}},
         "config": {**training, "steps": 6, "save_steps": 3}},
        {"stage": "continue-pretrain", "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 2}},
         "config": training},
        {"stage": "sft", "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 3}},
         "config": training},
        {"stage": "grpo", "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 4}},
         "config": {"steps": 2, "save_steps": 2, "max_prompt_length": 32, "max_completion_length": 12,
                    "rewards": [{"type": "unique_characters"}]}},
        {"stage": "evaluate", "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 5}},
         "config": {"metric": "perplexity"}},
    ]
    exp = call("/experiments", {"name": "七阶段主线", "tasks": tasks})
    call(f"/experiments/{exp['id']}/start", {})
    print(json.dumps({"experiment": exp["id"]}), flush=True)
    runs = exp["tasks"]
    prepared, initialized, pretrain = [wait(item["id"]) for item in runs[:3]]
    root = output(initialized, "model_config")
    call("/assets/" + root["asset_id"], {"name": "GPT-2 · 分支演示"}, "PATCH")
    dataset = output(prepared, "prepared_dataset")["id"]
    checkpoint = output(pretrain, "checkpoint", 3)
    assert checkpoint["can_full_resume"] and not output(pretrain, "checkpoint", 6)["can_full_resume"]
    version_id = checkpoint["id"]
    alias = call(f"/asset-versions/{version_id}/promote", {"name": "基线快照"})
    resumed_id = branch("断点续训", {"stage": "pretrain", "resume_checkpoint_id": version_id})
    weights_id = branch("指令微调分支", {"stage": "sft", "config": {**training, "save_steps": 1},
                                        "inputs": {"dataset": dataset, "model": version_id}})
    print(json.dumps({"checkpoint": version_id, "resume": resumed_id, "weights": weights_id}), flush=True)
    resumed, weights = wait(resumed_id), wait(weights_id)
    assert resumed["result"]["first_step"] == 4 and weights["result"]["first_step"] == 1
    assert resumed["result"]["device"] != "cpu" and weights["result"]["device"] != "cpu"
    continued, instructed, aligned, evaluated = [wait(item["id"]) for item in runs[3:]]
    assert evaluated["result"]["metrics"]["scored_tokens"] > 0
    tree = call("/model-lineage?version_id=" + alias["id"])
    assert tree["root_id"] == root["id"]
    nodes = {n["id"]: n for n in tree["nodes"]}
    for task, relation in [(resumed, "resume"), (weights, "weights")]:
        first = min((v for v in task["outputs"] if v["format"] == "checkpoint"), key=lambda v: v["step"])
        assert nodes[first["id"]]["relation"] == relation and nodes[first["id"]]["parent_id"] == version_id
        assert nodes[output(task, "model")["id"]]["start_mode"] == relation
    assert nodes[alias["id"]]["relation"] == "promotion" and nodes[alias["id"]]["parent_id"] == version_id
    parent = root
    for previous, task in zip([initialized, pretrain, continued, instructed],
                              [pretrain, continued, instructed, aligned], strict=True):
        assert task["result"]["parent_model_version_id"] == parent["id"]
        assert task["inputs"]["model"]["id"] == parent["id"]
        checks = sorted((v for v in task["outputs"] if v["format"] == "checkpoint"), key=lambda v: v["step"])
        assert checks
        for item in [*checks, output(task, "model")]:
            assert nodes[item["id"]]["parent_id"] == parent["id"]
            parent = item
    assert output(evaluated, "report")["id"] not in nodes
    print(json.dumps({"result": "PASS", "root": tree["root_id"], "nodes": len(nodes),
                      "resume_first_step": resumed["result"]["first_step"],
                      "weights_first_step": weights["result"]["first_step"],
                      "device": weights["result"]["device"]}), flush=True)


if __name__ == "__main__":
    verify((sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18089").rstrip("/"))
