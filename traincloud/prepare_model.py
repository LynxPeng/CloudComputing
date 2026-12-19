"""Prepare a versioned tokenizer and GPT-2 configuration from user settings."""

import json
from pathlib import Path
from uuid import UUID

from traincloud.artifacts import artifact_path, write_json
from traincloud.training_samples import causal_samples, load_rows


SPECIAL_TOKENS = ["<pad>", "<bos>", "<eos>", "<unk>"]


def dataset_for(root: Path, config: dict, upstream: list[dict], asset=None) -> Path:
    if asset is not None:
        return artifact_path(root, asset["path"])
    if "dataset_run_id" in config:
        dataset_run = UUID(config["dataset_run_id"])
        attempt = int(config.get("dataset_attempt", 1))
        if attempt < 1:
            raise ValueError("dataset_attempt must be positive")
        location = root / "runs" / str(dataset_run) / "attempts" / str(attempt)
        metadata = json.loads((location / "result.json").read_text(encoding="utf-8"))
        if "counts" not in metadata:
            raise ValueError("Selected run is not a prepared dataset")
        return location
    for previous in reversed(upstream):
        if previous["stage"] == "prepare-data":
            location = root / previous["result"]["dataset"]
            if not location.resolve().is_relative_to(root.resolve()):
                raise ValueError("Dataset output points outside the artifact volume")
            return location
    raise ValueError("Select a prepared dataset or add an upstream prepare-data stage")


def prepare_model(root: Path, output: Path, config: dict, upstream: list[dict], dataset_asset=None) -> dict:
    from tokenizers import Tokenizer, decoders, models, pre_tokenizers, trainers
    from transformers import GPT2Config, PreTrainedTokenizerFast

    dataset = dataset_for(root, config, upstream, dataset_asset)
    train_file = dataset / "train.jsonl"
    field = config.get("text_field", "text")
    options = config.get("gpt2", {})
    if not isinstance(options, dict) or set(options) - {"n_layer", "n_embd", "n_head", "n_positions"}:
        raise ValueError("gpt2 must contain only n_layer, n_embd, n_head or n_positions")
    layers = dimension(options, "n_layer", 6, 1, 24)
    hidden = dimension(options, "n_embd", 384, 32, 1024)
    heads = dimension(options, "n_head", 6, 1, 16)
    context = dimension(options, "n_positions", 256, 16, 4096)
    vocab = dimension(config, "vocab_size", 8192, 260, 65536)
    sequence_length = dimension(config, "sequence_length", min(128, context), 8, context)
    if hidden % heads:
        raise ValueError("n_embd must be divisible by n_head")

    def training_text():
        with train_file.open(encoding="utf-8") as source:
            for row, line in enumerate(source, 1):
                value = json.loads(line).get(field)
                if not isinstance(value, str) or not value:
                    raise ValueError(f"Training row {row} must contain nonempty text in {field!r}")
                yield value

    backend = Tokenizer(models.BPE(unk_token="<unk>"))
    backend.pre_tokenizer = pre_tokenizers.ByteLevel(add_prefix_space=False)
    backend.decoder = decoders.ByteLevel()
    backend.train_from_iterator(training_text(), trainer=trainers.BpeTrainer(
        vocab_size=vocab, initial_alphabet=pre_tokenizers.ByteLevel.alphabet(),
        special_tokens=SPECIAL_TOKENS, show_progress=False,
    ))
    tokenizer = PreTrainedTokenizerFast(
        tokenizer_object=backend, model_max_length=context, pad_token="<pad>",
        bos_token="<bos>", eos_token="<eos>", unk_token="<unk>",
    )
    model = GPT2Config(vocab_size=len(tokenizer), n_layer=layers, n_embd=hidden, n_head=heads,
                       n_positions=context, bos_token_id=tokenizer.bos_token_id,
                       eos_token_id=tokenizer.eos_token_id, pad_token_id=tokenizer.pad_token_id)
    bundle = output / "initialization"
    tokenizer.save_pretrained(bundle)
    model.save_pretrained(bundle)

    cache = output / "causal-samples"
    cache.mkdir()
    splits = {}
    for split in ("train", "validation", "test"):
        stats = {"documents": 0, "longest_document_tokens": 0, "documents_longer_than_sequence": 0}

        def encode(text):
            ids = tokenizer.encode(text, add_special_tokens=False, verbose=False)
            length = len(ids) + 1  # Each document is followed by EOS.
            stats["documents"] += 1
            stats["longest_document_tokens"] = max(stats["longest_document_tokens"], length)
            stats["documents_longer_than_sequence"] += int(length > sequence_length)
            return ids

        samples = causal_samples(load_rows(dataset / f"{split}.jsonl"), encode, tokenizer.eos_token_id,
                                 sequence_length, field)
        if split == "train" and not samples:
            raise ValueError("The selected dataset produces no usable training sequences")
        with (cache / f"{split}.jsonl").open("w", encoding="utf-8") as stream:
            for sample in samples:
                stream.write(json.dumps({"input_ids": sample["input_ids"]}) + "\n")
        splits[split] = {**stats, "samples": len(samples), "packed_tokens": sum(len(row["input_ids"]) for row in samples)}

    # GPT-2 ties the LM head to token embeddings and uses the default 4x MLP width.
    parameter_count = (len(tokenizer) + context) * hidden + layers * (12 * hidden**2 + 13 * hidden) + 2 * hidden
    preflight = output / "preflight.json"
    write_json(preflight, {"dataset": dataset.relative_to(root).as_posix(), "text_field": field,
                           "sequence_length": sequence_length, "parameter_count": parameter_count,
                           "tokenizer_vocab_size": len(tokenizer), "model_context_length": context,
                           "splits": splits})
    return {"model_config": bundle.relative_to(root).as_posix(), "architecture": "gpt2",
            "vocab_size": len(tokenizer), "context_length": context, "initialization": "from-config",
            "parameters": parameter_count, "preflight": preflight.relative_to(root).as_posix(),
            "sample_cache": cache.relative_to(root).as_posix(), "sample_sequence_length": sequence_length,
            "dataset_preflight": splits}


def dimension(source: dict, key: str, default: int, minimum: int, maximum: int) -> int:
    value = source.get(key, default)
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"{key} must be an integer between {minimum} and {maximum}")
    return value
