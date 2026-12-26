"""Normalize, deduplicate and split an uploaded dataset."""

import hashlib
import io
import json
import math
import os
import random
import re
from tempfile import TemporaryDirectory
from pathlib import Path
from uuid import UUID

from traincloud.artifacts import artifact_path


MAX_UPLOAD_BYTES = 16 * 1024 * 1024
PARQUET_MEDIA_TYPE = "application/vnd.apache.parquet"


def jsonl_rows(raw):
    for line_number, line in enumerate(raw.decode("utf-8-sig").splitlines(), 1):
        if line.strip():
            try:
                yield line_number, json.loads(line)
            except ValueError as error:
                raise ValueError(f"Invalid JSONL record at line {line_number}: {error}") from error


def parquet_rows(raw, columns):
    from pyarrow.parquet import ParquetFile

    source = ParquetFile(io.BytesIO(raw))
    if missing := set(columns) - set(source.schema_arrow.names):
        raise ValueError(f"Missing Parquet columns: {', '.join(sorted(missing))}")
    size = sum(source.metadata.row_group(index).total_byte_size for index in range(source.num_row_groups))
    if size > 128 * 1024 * 1024:
        raise ValueError("Expanded Parquet data exceeds 128 MiB")
    number = 0
    for batch in source.iter_batches(batch_size=1024, columns=list(columns)):
        for row in batch.to_pylist():
            number += 1
            yield number, row


def prepare_data(root: Path, output: Path, config: dict, asset: dict | None = None) -> dict:
    if not asset or "id" not in asset or "path" not in asset:
        raise ValueError("prepare-data requires a registered source dataset version")
    asset_id = UUID(asset["id"])
    fields = config.get("fields", {"text": "text"})
    if not isinstance(fields, dict) or not fields or not all(
        isinstance(key, str) and key and isinstance(value, str) and value for key, value in fields.items()
    ):
        raise ValueError("fields must map output field names to input field names")
    validation = float(config.get("validation_fraction", 0.1))
    test = float(config.get("test_fraction", 0.1))
    if not (math.isfinite(validation + test) and 0 <= validation and 0 <= test and validation + test < 1):
        raise ValueError("Split fractions must be nonnegative and sum to less than one")

    direct = re.fullmatch(r"hdfs-gallery/([0-9a-f]{64})\.jsonl", asset["path"])
    if direct and os.getenv("GALLERY_HDFS") != "true":
        raise ValueError("此公共数据版本需要 HDFS")
    source = Path(asset["path"]) if direct else artifact_path(root, asset["path"])
    if not direct and source.stat().st_size > MAX_UPLOAD_BYTES:
        raise ValueError("Uploaded dataset exceeds the supported size")
    storage = "shared"
    gallery = re.fullmatch(r"gallery/[a-z0-9-]+/([0-9a-f]{64})/raw.jsonl", asset["path"])
    if direct or (gallery and os.getenv("GALLERY_HDFS") == "true"):
        from traincloud.hdfs import publish, download
        digest = (direct or gallery)[1]
        path = f"/traincloud/gallery/{digest}.jsonl"
        if not direct:
            publish(source, path, source.stat().st_size)
        with TemporaryDirectory() as directory:
            local = Path(directory) / "raw.jsonl"
            download(path, local, digest)
            raw = local.read_bytes()
        storage = "hdfs"
    else:
        raw = source.read_bytes()
    if gallery and hashlib.sha256(raw).hexdigest() != gallery[1]:
        raise ValueError("Gallery source checksum mismatch")
    source_format = source.suffix[1:]
    rows = jsonl_rows(raw) if source_format == "jsonl" else parquet_rows(raw, dict.fromkeys(fields.values()))
    seen: set[str] = set()
    samples: list[dict] = []
    preview: list[dict] = []
    removed = {"duplicates": 0, "empty": 0}
    for row_number, row in rows:
        try:
            if not isinstance(row, dict):
                raise TypeError("Expected an object")
            mapped = {name: row[field] for name, field in fields.items()}
            if config.get("trim", True):
                mapped = {name: value.strip() if isinstance(value, str) else value for name, value in mapped.items()}
            key = json.dumps(mapped, sort_keys=True, ensure_ascii=False, allow_nan=False)
        except (TypeError, ValueError, KeyError) as exc:
            raise ValueError(f"Invalid {source_format} record at row {row_number}: {exc}") from exc
        if any(value is None or value == "" or value == [] for value in mapped.values()):
            removed["empty"] += 1
        elif config.get("deduplicate", True) and key in seen:
            removed["duplicates"] += 1
        else:
            seen.add(key)
            samples.append(mapped)
            if len(preview) < 3 and len(key.encode("utf-8")) <= 4096:
                preview.append(mapped)
    if not samples:
        raise ValueError("No usable dataset rows remain")

    if config.get("shuffle", True):
        random.Random(config.get("seed", 42)).shuffle(samples)
    validation_end = int(len(samples) * validation)
    test_end = validation_end + int(len(samples) * test)
    splits = {"validation": samples[:validation_end], "test": samples[validation_end:test_end],
              "train": samples[test_end:]}
    if not config.get("shuffle", True):
        cut = len(samples) - test_end
        splits = {"train": samples[:cut], "validation": samples[cut:cut + validation_end],
                  "test": samples[cut + validation_end:]}
    for split, records in splits.items():
        with (output / f"{split}.jsonl").open("w", encoding="utf-8", newline="\n") as file:
            for record in records:
                file.write(json.dumps(record, ensure_ascii=False, allow_nan=False) + "\n")
    return {"counts": {name: len(rows) for name, rows in splits.items()}, "removed": removed,
            "source_storage": storage,
            "source_sha256": hashlib.sha256(raw).hexdigest(), "asset_id": str(asset_id),
            "dataset": output.relative_to(root).as_posix(), "source_format": source_format, "preview": preview}
