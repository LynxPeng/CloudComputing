"""Names and atomic metadata writes on the shared artifact volume."""

import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from uuid import UUID


def run_directory(root: Path, run_id: UUID, attempt: int | None = None) -> Path:
    base = root / "runs" / str(run_id)
    if attempt is None:
        return base
    if attempt < 1:
        raise ValueError("Attempt must be positive")
    return base / "attempts" / str(attempt)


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
