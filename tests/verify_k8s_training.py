"""Exercise a full deployed training experiment through the unified HTTP API."""

import argparse
import io
import json
import math
import os
import tarfile
import time
from urllib.error import HTTPError
from urllib.request import Request

from verify_session import session_opener, upload_dataset


def verify(base, lifecycle=False, builtin_reward=False, require_tracking=False,
           gpu_resource="nvidia.com/gpu"):
    base = base.rstrip("/")
    session = session_opener(base)

    def call(path, data=None, content_type="application/json"):
        if isinstance(data, dict):
            data = json.dumps(data).encode()
        with session.open(Request(base + "/api" + path, data=data, headers={"Content-Type": content_type}), timeout=15) as response:
            return json.load(response)

    def wait(experiment_id, time_limit=240):
        deadline = time.monotonic() + time_limit
        while time.monotonic() < deadline:
            rows = call(f"/experiments/{experiment_id}")["tasks"]
            if all(row["status"] == "succeeded" for row in rows):
                return rows
            if any(row["status"] in {"failed", "canceled", "blocked"} for row in rows):
                raise RuntimeError(f"Experiment {experiment_id} failed: {rows}")
            time.sleep(2)
        raise TimeoutError(f"Experiment {experiment_id} timed out: {rows}")

    def submit(name, tasks):
        key = call("/experiments", {"name": name, "tasks": tasks})["id"]
        call(f"/experiments/{key}/start", {})
        return key

    def task_output(task_id, fmt):
        detail = call(f"/tasks/{task_id}")
        return next(v["id"] for v in detail["outputs"] if v["format"] == fmt)

    def prepare(name, rows, fields):
        exp = submit(name, [{
            "stage": "prepare-data",
            "inputs": {"source": upload_dataset(session, base, rows)["version_id"]},
            "config": {"fields": fields, "validation_fraction": 0.2, "test_fraction": 0.2},
        }])
        done = wait(exp)[0]
        return task_output(done["id"], "prepared_dataset")

    domain = prepare("验收数据：领域文本", [{"text": f"Weather report for station {i}. Light rain today."} for i in range(20)],
                     {"text": "text"})
    instructions = prepare("验收数据：指令", [{"prompt": f"Choose the word for item {i}.",
                           "completion": ["red", "blue", "green"][i % 3]} for i in range(24)],
                           {"prompt": "prompt", "completion": "completion"})
    corpus = [{"text": f"Sentence {i}. Blue water and green grass."} for i in range(20)]
    training_raw = upload_dataset(session, base, corpus)["version_id"]
    rewards = [{"type": "unique_characters"}]
    if not builtin_reward:
        source = "def reward(completions, parameters, **kwargs):\n    return [sum(map(ord, text)) % parameters['modulus'] for text in completions]\n"
        plugin = call("/rewards", {"source": source})["plugin_id"]
        rewards = [{"type": "python", "plugin_id": plugin, "parameters": {"modulus": 127}}]
    steps = {"steps": 2, "save_steps": 1, "sequence_length": 32}
    experiment = submit("验收：GPU 七阶段训练", [
        {"stage": "prepare-data", "inputs": {"source": training_raw},
         "config": {"fields": {"text": "text"}, "validation_fraction": 0.2, "test_fraction": 0.2}},
        {"stage": "prepare-model", "inputs": {"dataset": {"task_index": 0}},
         "config": {"shape": {"n_layer": 2, "n_embd": 64, "n_head": 4, "n_positions": 64},
                    "vocab_size": 512, "sequence_length": 32}},
        {"stage": "pretrain", "inputs": {"dataset": {"task_index": 0}, "model": {"task_index": 1}}, "config": steps},
        {"stage": "continue-pretrain", "inputs": {"dataset": domain, "model": {"task_index": 2}}, "config": steps},
        {"stage": "sft", "inputs": {"dataset": instructions, "model": {"task_index": 3}}, "config": steps},
        {"stage": "grpo", "inputs": {"dataset": instructions, "model": {"task_index": 4}},
         "config": {"steps": 3, "save_steps": 1, "max_prompt_length": 32,
                    "max_completion_length": 12, "rewards": rewards}},
        {"stage": "evaluate", "inputs": {"dataset": domain, "model": {"task_index": 5}},
         "config": {"metric": "perplexity"}},
    ])
    print(f"Verifying experiment {experiment}", flush=True)
    actual = wait(experiment, 420)
    for current in actual[2:6]:
        assert current["result"]["parent_model_version_id"], current
        assert current["result"]["device"] != "cpu", current
    metrics = call(f"/tasks/{actual[5]['id']}/metrics")["metrics"]
    assert any(item.get("grad_norm", 0) > 0 for item in metrics), metrics
    assert any(item.get("reward_std", 0) > 0 for item in metrics), metrics
    assert actual[2]["result"]["sample_source"] == "prepared_cache", actual[2]
    assert actual[1]["result"]["parameters"] == actual[2]["result"]["parameters"], actual[1]
    observations = call(f"/tasks/{actual[5]['id']}/observations")
    assert '"event": "result_committed"' in observations["log"], observations
    assert len(observations["rollouts"]) >= 2 and observations["rollouts"][0]["rewards"], observations
    report = actual[-1]["result"]
    assert report["model_version_id"] and report["metrics"]["scored_tokens"] > 0, report
    with session.open(base + f"/api/tasks/{actual[-1]['id']}/export", timeout=20) as archive:
        bundle = archive.read()
    assert bundle.startswith(b"\x1f\x8b")
    with tarfile.open(fileobj=io.BytesIO(bundle), mode="r:gz") as archive:
        assert not any(member.name.endswith("training_args.bin") for member in archive), "Export contains training metadata"
    model = call("/models", bundle, "application/gzip")["version_id"]
    reload_exp = submit("Reload exported model", [{
        "stage": "evaluate",
        "inputs": {"dataset": domain, "model": model},
        "config": {"metric": "perplexity"},
    }])
    reloaded = wait(reload_exp)[0]["result"]
    assert reloaded["metrics"]["scored_tokens"] == report["metrics"]["scored_tokens"], reloaded
    assert math.isclose(reloaded["metrics"]["perplexity"], report["metrics"]["perplexity"], rel_tol=1e-6), reloaded
    tracking_ids = [row["result"].get("mlflow_run_id") for row in actual]
    if require_tracking:
        assert all(tracking_ids) and reloaded.get("mlflow_run_id"), [row["result"] for row in actual]
    print(json.dumps({"experiment": experiment, "jobs": [row["job_uid"] for row in actual],
                      "metrics": report["metrics"], "mlflow_run_ids": tracking_ids,
                      "cached_train_samples": actual[1]["result"]["dataset_preflight"]["train"]["samples"],
                      "observed_rollouts": len(observations["rollouts"]),
                      "reload_experiment": reload_exp, "reload_metrics": reloaded["metrics"]}, ensure_ascii=False),
          flush=True)
    if lifecycle:
        sft_model = task_output(actual[4]["id"], "model")
        inputs = {"model": sft_model, "dataset": instructions}
        options = {"max_prompt_length": 32, "max_completion_length": 24, "rewards": rewards}
        verify_lifecycle(call, submit, inputs, options, gpu_resource)


def verify_lifecycle(call, submit, inputs, options, gpu_resource):
    experiments = []
    terminal = {"succeeded", "canceled", "failed", "blocked"}

    def launch(name, steps, rewards):
        config = {**options, "steps": steps, "save_steps": min(10, steps), "rewards": rewards}
        exp = submit(name, [{"stage": "grpo", "inputs": inputs, "config": config}])
        experiments.append(exp)
        return exp

    def snapshot(exp):
        run = call(f"/experiments/{exp}")["tasks"][0]
        records = call(f"/tasks/{run['id']}/metrics")["metrics"]
        return {"id": run["id"], "status": run["status"], "attempt": run["attempt"], "message": run["message"],
                "job_uid": run["job_uid"], "resume_checkpoint": run["resume_checkpoint"],
                "step": max((record.get("step", 0) for record in records), default=0),
                "first_step": records[0]["step"] if records else 0,
                "gradient": any(record.get("grad_norm", 0) > 0 for record in records)}

    def observe(check, targets, description):
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            rows = [snapshot(exp) for exp in targets]
            if check(*rows):
                return rows
            if any(row["status"] in {"failed", "blocked"} for row in rows):
                raise RuntimeError(f"{description}: {rows}")
            time.sleep(1)
        raise TimeoutError(f"{description}: {rows}")

    def cancel(row):
        return call(f"/tasks/{row['id']}/cancel", {})

    try:
        first = launch("GRPO concurrency A", 1500, options["rewards"])
        second = launch("GRPO concurrency B", 1500, [{"type": "unique_characters"}])
        print(json.dumps({"parallel_experiments": experiments}), flush=True)
        a, b = observe(lambda *rows: all(row["status"] == "running" and row["step"] >= 12 and row["gradient"]
                                         for row in rows), [first, second], "both GRPO jobs reach optimization steps")
        third = launch("GRPO concurrency C", 3, options["rewards"])
        before_a, before_b, waiting = observe(
            lambda x, y, z: x["status"] == y["status"] == "running" and x["step"] > a["step"]
            and y["step"] > b["step"] and z["status"] == "pending"
            and f"Insufficient {gpu_resource}" in (z["message"] or ""),
            [first, second, third], "two advancing GRPO jobs while third waits for GPU",
        )
        print(json.dumps({"simultaneous": [[a["step"], before_a["step"]], [b["step"], before_b["step"]]],
                          "pending": waiting, "first": before_a, "second": before_b}), flush=True)

        assert cancel(before_a)["status"] in {"canceling", "canceled"}
        canceled, unaffected, replacement = observe(
            lambda x, y, z: x["status"] == "canceled" and y["step"] > before_b["step"]
            and y["job_uid"] == before_b["job_uid"] and z["status"] == "succeeded"
            and z["step"] == 3 and z["gradient"],
            [first, second, third], "cancellation, unaffected second job and waiting job completes",
        )
        retry = call(f"/tasks/{canceled['id']}/retry?resume=true", {})
        assert retry == {"attempt": 2, "resume": True}, retry
        resumed, = observe(lambda row: row["attempt"] == 2 and row["step"] > 0,
                           [first], "resume produces training metrics")
        checkpoint = int(resumed["resume_checkpoint"].rsplit("checkpoint-", 1)[1])
        assert resumed["job_uid"] != canceled["job_uid"] and resumed["first_step"] == checkpoint + 1, resumed
        print(json.dumps({"canceled": canceled, "unaffected": unaffected, "replacement": replacement,
                          "resumed": resumed, "restored_step": checkpoint}), flush=True)
    finally:
        for exp in experiments:
            try:
                row = snapshot(exp)
                if row["status"] not in terminal:
                    cancel(row)
            except HTTPError as error:
                if error.code != 409:
                    print(f"Could not clean up verification experiment {exp}: {error}", flush=True)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("base", nargs="?", default="http://127.0.0.1:8000")
    cli.add_argument("--lifecycle", action="store_true", help="also verify shared GPU scheduling, cancel and retry")
    cli.add_argument("--builtin-reward", action="store_true", help="allow clusters that disable Python uploads")
    cli.add_argument("--require-tracking", action="store_true", help="require MLflow IDs for each stage")
    cli.add_argument("--gpu-resource", default=os.getenv("GPU_RESOURCE", "nvidia.com/gpu"),
                     help="GPU resource name expected in the scheduler's waiting condition")
    args = cli.parse_args()
    verify(args.base, lifecycle=args.lifecycle, builtin_reward=args.builtin_reward,
           require_tracking=args.require_tracking, gpu_resource=args.gpu_resource)
