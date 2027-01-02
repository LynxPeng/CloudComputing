"""Normalize, deduplicate and split an uploaded dataset."""

import hashlib
import io
import json
import os
import random
import re
import sqlite3
from array import array
from contextlib import closing
from itertools import chain
from tempfile import TemporaryDirectory
from pathlib import Path
from uuid import UUID

from traincloud.artifacts import artifact_path


MAX_UPLOAD_BYTES = 16 * 1024 * 1024
PARQUET_MEDIA_TYPE = "application/vnd.apache.parquet"


def jsonl_stream(chunks):
    # Split on LF before decoding so a UTF-8 code point may straddle any block.
    pending = bytearray()
    number = 0
    for block in chain(chunks, [b"\n"]):
        start = 0
        while start < len(block):
            end = block.find(b"\n", start)
            pending.extend(block[start:end if end >= 0 else len(block)])
            if len(pending) > MAX_UPLOAD_BYTES:
                raise ValueError(f"第 {number+1} 行超过 16 MiB")
            if end < 0:
                break
            number += 1
            line = pending.decode("utf-8-sig" if number == 1 else "utf-8")
            pending.clear()
            if line.strip():
                try:
                    yield number, json.loads(line)
                except ValueError as error:
                    raise ValueError(f"Invalid JSONL record at line {number}: {error}") from error
            start = end + 1


def jsonl_rows(raw):
    return jsonl_stream([raw])


def parquet_rows(raw, columns):
    from pyarrow.parquet import ParquetFile

    source = ParquetFile(raw if isinstance(raw, Path) else io.BytesIO(raw))
    if missing := set(columns) - set(source.schema_arrow.names):
        raise ValueError(f"Missing Parquet columns: {', '.join(sorted(missing))}")
    size = sum(source.metadata.row_group(index).total_byte_size for index in range(source.num_row_groups))
    if not isinstance(raw, Path) and size > 128 * 1024 * 1024:
        raise ValueError("Expanded Parquet data exceeds 128 MiB")
    number = 0
    for batch in source.iter_batches(batch_size=1024, columns=list(columns), use_threads=False):
        for row in batch.to_pylist():
            number += 1
            yield number, row


def private_rows(asset, fields):
    from traincloud import hdfs

    owner = os.getenv("PRIVATE_DATASET_OWNER")
    if not owner or os.getenv("GALLERY_HDFS") != "true":
        raise ValueError("Private dataset requires an authorized HDFS task")
    path, digest, fmt = hdfs.private_source(asset["path"], owner, asset["id"])

    def stream():
        with hdfs.tenant(owner):
            if fmt == "parquet":
                with TemporaryDirectory() as directory:
                    local = Path(directory) / "input.parquet"
                    hdfs.download(path, local, digest)
                    yield from parquet_rows(local, dict.fromkeys(fields.values()))
            else:
                yield from jsonl_stream(verified_blocks(path, digest))
    return stream(), digest, fmt


def verified_blocks(path, digest):
    from traincloud.hdfs import chunks
    checksum = hashlib.sha256()
    for block in chunks(path):
        checksum.update(block)
        yield block
    if checksum.hexdigest() != digest:
        raise ValueError("Dataset checksum mismatch")


def data_options(config):
    """Shared admission and execution contract, also usable in the small data image."""
    unknown = config.keys() - {"fields", "trim", "shuffle", "deduplicate", "seed",
                               "validation_fraction", "test_fraction"}
    if unknown:
        raise ValueError(f"Unknown prepare-data options: {', '.join(sorted(unknown))}")
    for key in ("shuffle", "trim", "deduplicate"):
        if key in config and type(config[key]) is not bool:
            raise ValueError(f"{key} must be a boolean")
    if type(config.get("seed", 42)) is not int:
        raise ValueError("seed must be an integer")
    fields = config.get("fields", {"text": "text"})
    if not isinstance(fields, dict) or not fields or not all(
        isinstance(key, str) and key.strip() and isinstance(value, str) and value.strip() for key, value in fields.items()
    ):
        raise ValueError("fields must map output field names to input field names")
    validation = config.get("validation_fraction", 0.1)
    test = config.get("test_fraction", 0.1)
    if any(type(f) not in (float, int) or not 0 <= f < 1 for f in (validation, test)) or validation + test >= 1:
        raise ValueError("validation_fraction and test_fraction must be nonnegative numbers with sum < 1")
    return fields, validation, test


def prepare_data(root: Path, output: Path, config: dict, asset: dict | None) -> dict:
    if not asset or "id" not in asset or "path" not in asset:
        raise ValueError("prepare-data requires a registered source dataset version")
    asset_id = UUID(asset["id"])
    fields, validation, test = data_options(config)

    if asset["path"].startswith("hdfs-private/"):
        rows, digest, fmt = private_rows(asset, fields)
        with closing(rows), closing(sqlite3.connect("")) as db:
            result = split_rows(db, rows, output, config, fields, validation, test, fmt)
        return {**result, "source_storage": "hdfs", "source_sha256": digest, "asset_id": str(asset_id),
                "dataset": output.relative_to(root).as_posix(), "source_format": fmt}
    direct = re.fullmatch(r"hdfs-gallery/([0-9a-f]{64})\.jsonl", asset["path"])
    if direct and os.getenv("GALLERY_HDFS") != "true":
        raise ValueError("此公共数据版本需要 HDFS")
    source = Path(asset["path"]) if direct else artifact_path(root, asset["path"])
    if not direct and source.stat().st_size > MAX_UPLOAD_BYTES:
        raise ValueError("Uploaded dataset exceeds the supported size")
    storage = "shared"
    gallery = re.fullmatch(r"gallery/[a-z0-9-]+/([0-9a-f]{64})/raw.jsonl", asset["path"])
    if direct:
        digest = direct[1]
        rows = jsonl_stream(verified_blocks(f"/traincloud/gallery/{digest}.jsonl", digest))
        storage = "hdfs"
    elif gallery and os.getenv("GALLERY_HDFS") == "true":
        from traincloud.hdfs import publish, download
        digest = gallery[1]
        path = f"/traincloud/gallery/{digest}.jsonl"
        publish(source, path, source.stat().st_size)
        with TemporaryDirectory() as directory:
            local = Path(directory) / "raw.jsonl"
            download(path, local, digest)
            raw = local.read_bytes()
        storage = "hdfs"
    else:
        raw = source.read_bytes()
    source_format = source.suffix[1:]
    if not direct:
        digest = hashlib.sha256(raw).hexdigest()
        if gallery and digest != gallery[1]:
            raise ValueError("Gallery source checksum mismatch")
        rows = jsonl_rows(raw) if source_format == "jsonl" else parquet_rows(raw, dict.fromkeys(fields.values()))
    # An empty SQLite filename creates a private temporary database deleted on close.
    # Keep the large text and deduplication index on worker disk, shuffle only row numbers.
    with closing(sqlite3.connect("" if direct else ":memory:")) as db:
        result = split_rows(db, rows, output, config, fields, validation, test, source_format)
    return {**result, "source_storage": storage, "source_sha256": digest, "asset_id": str(asset_id),
            "dataset": output.relative_to(root).as_posix(), "source_format": source_format}


def split_rows(db, rows, output, config, fields, validation, test, source_format):
    db.execute("CREATE TABLE samples (content TEXT NOT NULL, fingerprint BLOB UNIQUE)")
    count = 0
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
        else:
            fingerprint = hashlib.sha256(key.encode()).digest() if config.get("deduplicate", True) else None
            content = json.dumps(mapped, ensure_ascii=False, allow_nan=False)
            if not db.execute("INSERT OR IGNORE INTO samples VALUES (?,?)", (content, fingerprint)).rowcount:
                removed["duplicates"] += 1
                continue
            count += 1
            if len(preview) < 3 and len(key.encode("utf-8")) <= 4096:
                preview.append(mapped)
    if not count:
        raise ValueError("No usable dataset rows remain")

    samples = range(1, count+1)
    if config.get("shuffle", True):
        samples = array("Q", samples)
        random.Random(config.get("seed", 42)).shuffle(samples)
        samples = memoryview(samples)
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
            for index in records:
                file.write(db.execute("SELECT content FROM samples WHERE rowid=?", (index,)).fetchone()[0] + "\n")
    result = {"counts": {name: len(rows) for name, rows in splits.items()}, "removed": removed, "preview": preview}
    empty = [key for key, fraction in (("validation", validation), ("test", test)) if fraction and not splits[key]]
    if empty:
        result["warnings"] = [f"划分后为空的分集：{', '.join(empty)}，请增加样本或调整划分比例。"]
    return result
