"""Offline hand-off between the separately built data and CPU training images."""
import json
import os
import sys
from pathlib import Path
from uuid import uuid4

from traincloud.artifacts import run_directory, write_json
from traincloud.output_validation import verify_output
from traincloud.worker import execute


ROOT = Path("/artifacts")


def run(stage, config, inputs):
    key = uuid4()
    folder = run_directory(ROOT, key, 1)
    write_json(folder / "request.json", {"stage": stage, "config": config, "inputs": inputs})
    result = execute(ROOT, key, 1, stage)
    verify_output(ROOT, folder, stage, config, result, inputs)
    return str(key), result


def prepare():
    import pyarrow as pa
    import pyarrow.parquet as pq

    rows = [{"text": f"Example {i}. Blue water meets green grass."} for i in range(20)]
    (ROOT / "raw.jsonl").write_text("\n".join(map(json.dumps, rows)), encoding="utf-8")
    pq.write_table(pa.Table.from_pylist(rows), ROOT / "raw.parquet")
    for name in ("raw.jsonl", "raw.parquet"):
        source = {"id": str(uuid4()), "format": "raw_dataset", "path": name}
        key, data = run("prepare-data", {}, {"source": source})
        assert data["counts"] == {"train": 16, "validation": 2, "test": 2}
    dataset = {"id": key, "format": "prepared_dataset", "path": data["dataset"]}
    key, model = run("prepare-model", {"shape": {"n_layer": 1, "n_embd": 32, "n_head": 2,
                                                   "n_positions": 64}, "vocab_size": 300,
                                      "sequence_length": 32}, {"dataset": dataset})
    write_json(ROOT / "inputs.json", {"dataset": dataset, "model": {
        "id": key, "format": "model_config", "path": model["model_config"]}})


if __name__ == "__main__":
    assert os.getuid() == 10001
    if sys.argv[1] == "prepare":
        prepare()
    elif sys.argv[1] == "train":
        _, trained = run("pretrain", {"steps": 1, "sequence_length": 32},
                         json.loads((ROOT / "inputs.json").read_text()))
        assert trained["sample_source"] == "prepared_cache" and trained["steps"] == 1
    else:
        raise ValueError("Choose prepare or train")
