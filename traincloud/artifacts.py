"""Names and atomic metadata writes on the shared artifact volume."""

import json
import os
import shutil
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from uuid import UUID


def run_directory(root: Path, run_id: UUID, attempt: int | None = None) -> Path:
    base = root / "runs" / str(run_id)
    if attempt is None:
        return base
    if attempt < 1:
        raise ValueError("Attempt must be positive")
    return base / "attempts" / str(attempt)


def _volume_path(path: Path) -> Path:
    # Windows can resolve paths on the same volume using either DOS or extended-length names.
    if os.name == "nt" and path.drive.startswith("\\\\?\\"):
        name = str(path)[4:]
        if name.startswith("UNC\\"):
            return Path("\\\\" + name[4:])
        if path.drive.endswith(":"):
            return Path(name)
    return path


def artifact_path(root: Path, relative: str) -> Path:
    path = (root / relative).resolve()
    if not _volume_path(path).is_relative_to(_volume_path(root.resolve())):
        raise ValueError("Artifact refers to a path outside the shared volume")
    return path


def checkpoint_manifest(path: Path) -> dict | None:
    """Read the metadata only when all files needed to restore training are present."""
    try:
        commit = json.loads((path / "commit.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if (not isinstance(commit, dict) or type(commit.get("step")) is not int or commit["step"] < 0
            or path.name != f"checkpoint-{commit['step']}"
            or commit.get("training_method") not in ("full", "lora", "qlora")
            or commit.get("objective") not in ("causal_lm", "masked_lm")):
        return None
    required = {"trainer_state.json", "optimizer.pt", "scheduler.pt"}
    if commit["training_method"] != "full":
        required.add("low_rank.safetensors")
    if (path / "rng_state_0.pth").exists() or (path / "rng_state_1.pth").exists():
        required.update({"rng_state_0.pth", "rng_state_1.pth"})
    else:
        required.add("rng_state.pth")
    if not all((path / name).is_file() for name in required):
        return None
    if not any((path / name).is_file() for name in ("model.safetensors", "model.safetensors.index.json")):
        return None
    return commit


def latest_checkpoint(output: Path) -> Path | None:
    paths = (output / "published-checkpoints").glob("checkpoint-*")
    valid = (path for path in paths if checkpoint_manifest(path))
    return max(valid, key=lambda path: int(path.name.removeprefix("checkpoint-")), default=None)


def snapshot_checkpoint(source: Path, directory: Path) -> Path:
    """Publish a complete copy outside the trainer's rotating checkpoints."""
    destination = directory / source.name
    if destination.is_dir():
        return destination
    directory.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".pending-", dir=directory) as temporary:
        staged = Path(temporary) / "checkpoint"
        shutil.copytree(source, staged)
        staged.rename(destination)
    return destination


def write_json(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as stream:
            temporary = Path(stream.name)
            json.dump(payload, stream, ensure_ascii=False, allow_nan=False)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
