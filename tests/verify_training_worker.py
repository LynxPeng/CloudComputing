"""Exercise all seven stage entry points without a control plane."""

import io
import json
import os
import subprocess
import sys
import tarfile
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from traincloud.artifacts import run_directory, write_json
from traincloud.worker import execute
from traincloud.output_validation import verify_output


def verify(root):
    import torch
    from safetensors.torch import load_file
    root = root.resolve()

    def upload_source(rows):
        key = uuid4()
        rel = f"uploads/{key}.jsonl"
        path = root / rel
        path.parent.mkdir(exist_ok=True)
        path.write_text("\n".join(map(json.dumps, rows)), encoding="utf-8")
        return {"id": str(key), "format": "raw_dataset", "path": rel}

    def perform(stage, options, inputs, resume_checkpoint=None):
        identity = uuid4()
        args = {"stage": stage, "config": options, "inputs": inputs,
                "resume_checkpoint": resume_checkpoint}
        directory = run_directory(root, identity, 1)
        write_json(directory / "request.json", args)
        result = execute(root, identity, 1, stage)
        verify_output(root, directory, stage, options, result, inputs)
        return {"id": str(identity), "stage": stage, "result": result}

    def prepared_asset(run):
        return {"id": run["id"], "format": "prepared_dataset", "path": run["result"]["dataset"]}

    def model_asset(run):
        if "model_config" in run["result"]:
            return {"id": run["id"], "format": "model_config", "path": run["result"]["model_config"]}
        return {"id": run["id"], "format": "model", "path": run["result"]["model"]}

    rows = [{"text": f"Training sentence {number}. Blue water meets green grass."} for number in range(20)]
    data = perform("prepare-data", {"fields": {"text": "text"}, "validation_fraction": 0.2, "test_fraction": 0.2},
                   {"source": upload_source(rows)})
    small = {"steps": 2, "sequence_length": 32, "save_steps": 1}
    model = perform("prepare-model", {"shape": {"n_layer": 2, "n_embd": 64, "n_head": 4,
                                               "n_positions": 64}, "vocab_size": 512,
                                      "sequence_length": 32}, {"dataset": prepared_asset(data)})
    before = perform("pretrain", small, {"dataset": prepared_asset(data), "model": model_asset(model)})
    preflight = json.loads((root / model["result"]["preflight"]).read_text(encoding="utf-8"))
    assert preflight["sequence_length"] == 32 and preflight["splits"]["train"]["samples"] > 0, preflight
    assert preflight["parameter_count"] == before["result"]["parameters"], preflight
    assert before["result"]["sample_source"] == "prepared_cache", before
    different_context = perform("pretrain", {"steps": 1, "sequence_length": 24},
                                {"dataset": prepared_asset(data), "model": model_asset(model)})
    assert different_context["result"]["sample_source"] == "tokenized_on_worker", different_context
    # Reload an earlier checkpoint using the same settings for the same step schedule.
    assert Path(before["result"]["checkpoint"]).parent.name == "published-checkpoints"
    checkpoint_one = Path(before["result"]["checkpoint"]).parent / "checkpoint-1"
    resumed = perform("pretrain", small, {"dataset": prepared_asset(data), "model": model_asset(model)},
                      checkpoint_one.as_posix())
    assert resumed["result"]["first_step"] == 2 and resumed["result"]["steps"] == small["steps"], resumed

    def state_pair(name, *, weights_only=True):
        # Only read checkpoints produced above inside this test's private temporary directory.
        return [torch.load(root / run["result"]["checkpoint"] / name, map_location="cpu", weights_only=weights_only)
                for run in (before, resumed)]

    original_opt, resumed_opt = state_pair("optimizer.pt")
    assert original_opt["param_groups"] == resumed_opt["param_groups"]
    torch.testing.assert_close(original_opt["state"], resumed_opt["state"], atol=1e-6, rtol=1e-6)
    original_schedule, resumed_schedule = state_pair("scheduler.pt")
    assert original_schedule == resumed_schedule
    import numpy as np
    original_rng, resumed_rng = state_pair("rng_state.pth", weights_only=False)
    assert original_rng["python"] == resumed_rng["python"]
    np.testing.assert_equal(original_rng["numpy"], resumed_rng["numpy"])
    assert torch.equal(original_rng["cpu"], resumed_rng["cpu"])

    def weights(run):
        return load_file(root / run["result"]["model"] / "model.safetensors")

    resumed_weights, uninterrupted_weights = weights(resumed), weights(before)
    assert all(torch.allclose(value, uninterrupted_weights[key], atol=1e-6, rtol=1e-6)
               for key, value in resumed_weights.items()), "Resumed weights differ from uninterrupted training"

    domain_rows = [{"text": f"A weather report from sector {i}. The temperature is mild."} for i in range(16)]
    domain = perform("prepare-data", {"fields": {"text": "text"}, "validation_fraction": 0.2, "test_fraction": 0.2},
                     {"source": upload_source(domain_rows)})
    continuous = perform("continue-pretrain", small,
                         {"dataset": prepared_asset(domain), "model": model_asset(before)})
    assert continuous["result"]["parent_model_version_id"] == before["id"]

    dialogue = [{"prompt": f"Choose a word for label {i}.", "completion": ["red", "blue", "green"][i % 3]}
                for i in range(24)]
    instructions = perform("prepare-data", {"fields": {"prompt": "prompt", "completion": "completion"},
                                            "validation_fraction": 0.2, "test_fraction": 0.2},
                           {"source": upload_source(dialogue)})
    tuned = perform("sft", small, {"dataset": prepared_asset(instructions), "model": model_asset(continuous)})
    assert tuned["result"]["parent_model_version_id"] == continuous["id"]

    plugin = uuid4()
    plugin_path = root / "plugins" / f"{plugin}.py"
    plugin_path.parent.mkdir()
    plugin_path.write_text(
        "def reward(completions, parameters, **kwargs):\n"
        "    return [sum(ord(ch) for ch in value) % parameters['modulus'] for value in completions]\n",
        encoding="utf-8",
    )
    aligned = perform("grpo", {"steps": 3, "save_steps": 1,
                               "max_prompt_length": 32, "max_completion_length": 12,
                               "rewards": [{"type": "python", "plugin_id": str(plugin),
                                            "parameters": {"modulus": 127}}]},
                      {"dataset": prepared_asset(instructions), "model": model_asset(tuned)})
    assert aligned["result"]["parent_model_version_id"] == tuned["id"]
    rollouts = [json.loads(line) for line in (root / aligned["result"]["rollouts"]).read_text(encoding="utf-8").splitlines()]
    assert len(rollouts) >= 2 and all(item["prompt"].startswith("Choose a word") for item in rollouts), rollouts
    assert all(item["rewards"]["python_1"] == sum(map(ord, item["completion"])) % 127 for item in rollouts), rollouts
    metrics = [json.loads(line) for line in (root / aligned["result"]["metrics"]).read_text().splitlines()]
    assert any(record.get("grad_norm", 0) > 0 for record in metrics), metrics
    assert any(record.get("reward_std", 0) > 0 for record in metrics), metrics
    elapsed = [record["elapsed_seconds"] for record in metrics]
    assert 0 < elapsed[0] <= elapsed[-1] and elapsed == sorted(elapsed), metrics
    if os.getenv("TRAIN_DEVICE") == "cpu":
        assert all("gpu_peak_allocated_bytes" not in record for record in metrics), metrics
    else:
        assert all(record["gpu_peak_allocated_bytes"] > 0 for record in metrics), metrics
    aligned_weights, tuned_weights = weights(aligned), weights(tuned)
    assert any(not torch.equal(value, tuned_weights[key]) for key, value in aligned_weights.items())

    report = perform("evaluate", {"metric": "perplexity"},
                     {"dataset": prepared_asset(domain), "model": model_asset(aligned),
                      "baseline": model_asset(before)})["result"]
    assert report["metrics"]["scored_tokens"] > 0 and "baseline" in report, report
    from transformers import AutoModelForCausalLM, AutoTokenizer
    export_root = root / "reloaded"
    export_root.mkdir()
    with tarfile.open(fileobj=io.BytesIO((root / report["export"]).read_bytes()), mode="r:gz") as archive:
        for member in archive.getmembers():
            assert member.isfile() and (export_root / member.name).resolve().is_relative_to(export_root), member.name
            assert not member.name.endswith("training_args.bin"), member.name
            destination = export_root / member.name
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(archive.extractfile(member).read())
    exported = AutoModelForCausalLM.from_pretrained(export_root / "model", local_files_only=True).eval()
    tokenizer = AutoTokenizer.from_pretrained(export_root / "model", local_files_only=True)
    original_path = root / aligned["result"]["model"]
    original = AutoModelForCausalLM.from_pretrained(original_path, local_files_only=True).eval()
    original_tokenizer = AutoTokenizer.from_pretrained(original_path, local_files_only=True)
    text = rollouts[0]["prompt"]
    prompt = tokenizer(text, return_tensors="pt")
    assert tokenizer.encode(text) == original_tokenizer.encode(text)
    with torch.inference_mode():
        expected = original(input_ids=prompt.input_ids, attention_mask=prompt.attention_mask).logits
        torch.testing.assert_close(exported(**prompt).logits, expected)
    identity = uuid4()
    failed_run = run_directory(root, identity, 1)
    write_json(failed_run / "request.json", {"stage": "prepare-data", "config": {}, "inputs": {}})
    failed = subprocess.run([sys.executable, "-m", "traincloud.worker", "--run", str(identity), "--attempt", "1",
                             "--stage", "prepare-data"], env={**os.environ, "ARTIFACT_ROOT": str(root)},
                            capture_output=True, text=True)
    saved_log = (failed_run / "worker.log").read_text(encoding="utf-8")
    assert failed.returncode != 0 and "ValueError" in saved_log and "ValueError" in failed.stderr
    print(json.dumps({"verified": "seven stages, resume, reward, baseline, export reload", **report}), flush=True)


if __name__ == "__main__":
    os.environ["ALLOW_PYTHON_REWARDS"] = "true"
    with TemporaryDirectory() as temporary:
        verify(Path(temporary))
