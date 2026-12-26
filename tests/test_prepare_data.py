import json
import unittest
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID

from traincloud.prepare_data import prepare_data


class PrepareDataTests(unittest.TestCase):
    def test_deduplicates_normalized_rows_before_stable_split(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            asset = UUID("92c41e62-f366-4abb-a062-a1851113da00")
            uploads = root / "uploads"
            uploads.mkdir()
            entries = [" Alpha ", "Alpha", "Beta", "Gamma", "Delta", ""]
            (uploads / f"{asset}.jsonl").write_text(
                "\n".join(json.dumps({"input": value}) for value in entries), encoding="utf-8"
            )
            source = {"id": str(asset), "format": "raw_dataset", "path": f"uploads/{asset}.jsonl"}
            options = {"fields": {"text": "input"},
                       "validation_fraction": 0.25, "test_fraction": 0.25, "seed": 7}
            prepared = root / "prepared"
            prepared.mkdir()
            report = prepare_data(root, prepared, options, source)
            self.assertEqual(report["counts"], {"train": 2, "validation": 1, "test": 1})
            datasets = {
                split: [json.loads(line)["text"] for line in
                        (prepared / f"{split}.jsonl").read_text(encoding="utf-8").splitlines()]
                for split in report["counts"]
            }
            self.assertCountEqual(sum(datasets.values(), []), ["Alpha", "Beta", "Gamma", "Delta"])
            self.assertEqual(report["removed"], {"duplicates": 1, "empty": 1})
            self.assertEqual(prepare_data(root, prepared, options, source)["source_sha256"], report["source_sha256"])
            options.update(trim=False, deduplicate=False, shuffle=False)
            result = prepare_data(root, prepared, options, source)
            self.assertEqual(result["counts"], {"train": 3, "validation": 1, "test": 1})
            values = [json.loads(line)["text"] for split in ("train", "validation", "test")
                      for line in (prepared / f"{split}.jsonl").read_text(encoding="utf-8").splitlines()]
            self.assertEqual(values, entries[:-1])

    @unittest.skipUnless(find_spec("pyarrow"), "PyArrow is installed in the data worker")
    def test_parquet_ingest_preserves_nested_fields_and_reports_preview(self):
        import pyarrow as pa
        import pyarrow.parquet as pq

        with TemporaryDirectory() as directory:
            root = Path(directory)
            asset = UUID("92c41e62-f366-4abb-a062-a1851113da00")
            uploads = root / "uploads"
            uploads.mkdir()
            dialogue = [{"role": "user", "content": "Choose a word."}]
            pq.write_table(pa.Table.from_pylist([{"dialogue": dialogue}, {"dialogue": dialogue}]),
                           uploads / f"{asset}.parquet")
            prepared = root / "prepared"
            prepared.mkdir()
            source = {"id": str(asset), "format": "raw_dataset", "path": f"uploads/{asset}.parquet"}
            result = prepare_data(root, prepared, {"fields": {"messages": "dialogue"}}, source)
            self.assertEqual(result["source_format"], "parquet")
            self.assertEqual(result["removed"]["duplicates"], 1)
            self.assertEqual(result["preview"], [{"messages": dialogue}])
            self.assertEqual(json.loads((prepared / "train.jsonl").read_text(encoding="utf-8")), {"messages": dialogue})
