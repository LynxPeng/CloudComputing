import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from traincloud.artifacts import snapshot_checkpoint, write_json


class CheckpointSnapshotTest(unittest.TestCase):
    def test_snapshot_survives_replacement_and_removal_in_trainer_directory(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "checkpoints" / "checkpoint-5"
            write_json(source / "commit.json", {"step": 5})
            weights = source / "model.safetensors"
            weights.write_bytes(b"version one")
            published = snapshot_checkpoint(source, root / "published-checkpoints")
            weights.write_bytes(b"changed")
            self.assertEqual(snapshot_checkpoint(source, published.parent), published)
            weights.unlink()
            self.assertEqual((published / "model.safetensors").read_bytes(), b"version one")


if __name__ == "__main__":
    unittest.main()
