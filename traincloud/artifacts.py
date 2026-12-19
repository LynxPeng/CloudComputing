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


def artifact_path(root: Path, relative: str) -> Path:
    path = (root / relative).resolve()
    if not path.is_relative_to(root.resolve()):
        raise ValueError("Artifact refers to a path outside the shared volume")
    return path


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
