"""Commit and recheck the stage-specific files belonging to a single attempt."""
import hashlib
import json
import re
import tarfile

from traincloud.artifacts import checkpoint_manifest, write_json
from traincloud.model_import import model_files


def _object(path):
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"Invalid {path.name}")
    return value


def _files(root, directory, stage, config, result, inputs):
    if directory.is_symlink():
        raise ValueError("Unexpected attempt directory")

    def check_input(slot, value):
        if slot not in inputs or inputs[slot]["id"] != value:
            raise ValueError(f"Unexpected {slot} version")

    def expected(key, suffix):
        path = directory / suffix
        if result.get(key) != path.relative_to(root).as_posix() or path.is_symlink():
            raise ValueError(f"Missing or misplaced output: {key}")
        return path

    def splits(folder, counts):
        if not isinstance(counts, dict):
            raise ValueError("Missing split counts")
        for name in ("train", "validation", "test"):
            n = counts.get(name)
            path = folder / f"{name}.jsonl"
            if type(n) is not int or n < int(name == "train") or bool(n) != bool(path.stat().st_size):
                raise ValueError(f"Invalid {name} split")
            yield path, n

    if stage in {"prepare-data", "import-dataset"}:
        folder = expected("dataset", "dataset" if stage == "import-dataset" else "")
        yield from splits(folder, result.get("counts"))
        if stage == "import-dataset":
            if _object(folder / "source.json") != result.get("source"):
                raise ValueError("Inconsistent dataset provenance")
            yield folder / "source.json", None
        else:
            check_input("source", result.get("asset_id"))
    elif stage == "prepare-model":
        for path in model_files(expected("model_config", "initialization"), initialized=False):
            yield path, None
        preflight = expected("preflight", "preflight.json")
        report = _object(preflight)
        if not report.get("dataset") or report["dataset"] != inputs.get("dataset", {}).get("path"):
            raise ValueError("Unexpected preflight dataset")
        info = report.get("splits")
        if not isinstance(info, dict) or info != result.get("dataset_preflight"):
            raise ValueError("Missing or inconsistent preflight")
        yield preflight, None
        cache = expected("sample_cache", "masked-samples" if result.get("objective") == "masked_lm" else "causal-samples")
        yield from splits(cache, {k: v.get("samples") for k, v in info.items() if isinstance(v, dict)})
    elif stage == "evaluate":
        report = expected("report", "report.json")
        summary = _object(report)
        check_input("model", summary.get("model_version_id"))
        check_input("dataset", summary.get("dataset_version_id"))
        if "baseline" in inputs or "baseline" in summary:
            baseline = summary.get("baseline")
            check_input("baseline", baseline.get("model_version_id") if isinstance(baseline, dict) else None)
        if not summary.get("metrics") or any(result.get(k) != v for k, v in summary.items()):
            raise ValueError("Missing or inconsistent evaluation report")
        yield report, None
        yield expected("export", "model.tar.gz"), None
    elif stage in {"import-model", "pretrain", "continue-pretrain", "sft", "grpo"}:
        for path in model_files(expected("model", "model")):
            yield path, None
        if stage != "import-model":
            check_input("model", result.get("parent_model_version_id"))
            step = str(result.get("checkpoint")).rsplit("/", 1)[-1]
            if not re.fullmatch(r"checkpoint-[0-9]+", step):
                raise ValueError("Missing final checkpoint")
            snapshot = expected("checkpoint", f"published-checkpoints/{step}")
            commit = checkpoint_manifest(snapshot, config.get("workers", 1))
            if (snapshot.parent.is_symlink() or not commit or commit["objective"] != result.get("objective")
                    or commit["training_method"] != config.get("training_method", "full")
                    or commit["step"] != result.get("steps")
                    or commit["step"] != config.get("steps", 10 if stage == "grpo" else 20)):
                raise ValueError("Incomplete training checkpoint")
            yield snapshot / "commit.json", None
            yield expected("metrics", "metrics.jsonl"), None
            if stage == "grpo":
                yield expected("rollouts", "rollouts.jsonl"), None
            yield directory / "effective-training-config.json", None
    else:
        raise ValueError("Unknown stage")


def _inventory(root, directory, stage, config, result, inputs, *, worker):
    files = {}
    for path, rows in _files(root, directory, stage, config, result, inputs):
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"Missing {path.name}")
        size = path.stat().st_size
        if not size and rows != 0:
            raise ValueError(f"Empty {path.name}")
        name = path.relative_to(directory).as_posix()
        entry = files[name] = {"bytes": size}
        if rows is not None:
            entry["rows"] = rows
        with path.open("rb") as stream:
            if worker:
                digest = hashlib.sha256()
                lines = 0
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(block)
                    if rows is not None:
                        lines += block.count(b"\n")
                if rows is not None and rows != lines:
                    raise ValueError(f"Incorrect row count for {name}")
                entry["sha256"] = digest.hexdigest()
            elif size and not stream.read(1):
                raise ValueError(f"Unreadable {name}")
    return files


def commit_output(root, directory, stage, config, result, inputs):
    """Do bulk I/O in the worker before publishing the result, outside database locks."""
    files = _inventory(root, directory, stage, config, result, inputs, worker=True)
    if stage == "evaluate":
        with tarfile.open(directory / "model.tar.gz", "r|gz") as archive:
            names = {member.name for member in archive if member.isfile() and member.size}
        if "report.json" not in names or "model/config.json" not in names or not any(
                name.endswith(".safetensors") for name in names):
            raise ValueError("Incomplete model export")
    write_json(directory / "output-files.json", {"stage": stage, "inputs": inputs, "files": files})


def verify_output(root, directory, stage, config, result, inputs):
    files = _inventory(root, directory, stage, config, result, inputs, worker=False)
    manifest = _object(directory / "output-files.json")
    if manifest.get("stage") != stage or manifest.get("inputs") != inputs:
        raise ValueError("Stage or input versions changed since publication")
    saved = manifest.get("files")
    if not isinstance(saved, dict) or saved.keys() != files.keys() or any(
        not isinstance(saved[name], dict) or any(saved[name].get(k) != v for k, v in entry.items())
        or not re.fullmatch("[0-9a-f]{64}", str(saved[name].get("sha256")))
        for name, entry in files.items()
    ):
        raise ValueError("Output files changed since publication")
