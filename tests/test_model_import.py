import io
import tarfile
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from traincloud.model_import import unpack_model


class ModelImportTests(unittest.TestCase):
    def make_archive(self, root, entries):
        path = root / "input.tar.gz"
        with tarfile.open(path, "w:gz") as archive:
            for name, content in entries.items():
                info = tarfile.TarInfo(name)
                info.size = len(content)
                archive.addfile(info, io.BytesIO(content))
        return path

    def test_export_layout_can_be_reimported(self):
        with TemporaryDirectory() as directory:
            path = Path(directory)
            model = path / "model"
            model.mkdir()
            archive = self.make_archive(path, {"model/config.json": b"{}", "model/tokenizer.json": b"{}",
                                               "model/model.safetensors": b"opaque weights", "report.json": b"{}"})
            unpack_model(archive, model)
            self.assertEqual((model / "model.safetensors").read_bytes(), b"opaque weights")

    def test_previous_export_omits_training_arguments_during_import(self):
        with TemporaryDirectory() as directory:
            path = Path(directory)
            model = path / "model"
            model.mkdir()
            archive = self.make_archive(path, {"model/config.json": b"{}", "model/tokenizer.json": b"{}",
                                               "model/model.safetensors": b"opaque weights",
                                               "model/training_args.bin": b"opaque training metadata"})
            unpack_model(archive, model)
            self.assertFalse((model / "training_args.bin").exists())
            self.assertEqual((model / "model.safetensors").read_bytes(), b"opaque weights")

    def test_index_must_reference_an_imported_weight_shard(self):
        with TemporaryDirectory() as directory:
            path = Path(directory)
            model = path / "model"
            model.mkdir()
            archive = self.make_archive(path, {"config.json": b"{}", "tokenizer.json": b"{}",
                                               "model.safetensors": b"opaque weights",
                                               "model.safetensors.index.json": b'{"weight_map":{"a":"../other.safetensors"}}'})
            with self.assertRaisesRegex(ValueError, "outside the model bundle"):
                unpack_model(archive, model)
