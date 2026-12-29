"""Extract a portable safetensors export without interpreting embedded code."""

import json
import re
import shutil
import tarfile
from pathlib import PurePosixPath


MAX_MODEL_BYTES = 512 * 1024 * 1024
MODEL_FILE = re.compile(
    r"(?:config\.json|generation_config\.json|tokenizer\.json|tokenizer_config\.json|"
    r"special_tokens_map\.json|added_tokens\.json|vocab\.json|vocab\.txt|merges\.txt|tokenizer\.model|chat_template\.jinja|"
    r"model(?:-[0-9]{5}-of-[0-9]{5})?\.safetensors(?:\.index\.json)?)"
)


def unpack_model(archive_path, destination):
    written: set[str] = set()
    expanded = 0
    with tarfile.open(archive_path, mode="r|gz") as archive:
        for member in archive:
            name = PurePosixPath(member.name)
            if member.isdir() and name.parts == ("model",):
                continue
            if member.isfile() and name.parts == ("report.json",) and member.size <= 1024 * 1024:
                continue
            if member.isfile() and name.parts == ("model", "training_args.bin") and member.size <= 1024 * 1024:
                # Earlier exports included the trainer's serialized arguments, which inference does not need.
                continue
            if not member.isfile() or name.is_absolute() or len(name.parts) > 2 or name.parent not in {
                PurePosixPath("."), PurePosixPath("model")
            } or not MODEL_FILE.fullmatch(name.name):
                raise ValueError(f"Unsupported file in model archive: {member.name}")
            expanded += member.size
            if expanded > MAX_MODEL_BYTES or name.name in written or len(written) >= 512:
                raise ValueError("Model archive is oversized or contains duplicate files")
            source = archive.extractfile(member)
            if source is None:
                raise ValueError("Could not read model archive entry")
            with source, (destination / name.name).open("xb") as output:
                shutil.copyfileobj(source, output)
            written.add(name.name)
    if "config.json" not in written or not any(name.endswith(".safetensors") for name in written):
        raise ValueError("Model archive must contain config.json and safetensors weights")
    if not {"tokenizer.json", "tokenizer.model", "vocab.json", "vocab.txt"} & written:
        raise ValueError("Model archive must contain tokenizer files")
    if "model.safetensors.index.json" in written:
        try:
            index = json.loads((destination / "model.safetensors.index.json").read_text(encoding="utf-8"))
            shards = set(index["weight_map"].values())
        except (AttributeError, TypeError, KeyError, ValueError) as error:
            raise ValueError("Invalid safetensors shard index") from error
        if not shards or not all(isinstance(shard, str) and shard.endswith(".safetensors") and shard in written
                                for shard in shards):
            raise ValueError("Safetensors index references files outside the model bundle")
