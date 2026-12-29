"""Prepare a versioned tokenizer and a causal or masked language model."""

import json
from pathlib import Path

from traincloud.artifacts import artifact_path, write_json
from traincloud.training_samples import CAUSAL_MODEL_INPUTS, causal_samples, load_rows


SPECIAL_TOKENS = ["<pad>", "<bos>", "<eos>", "<unk>"]
ARCHITECTURES = [
    {"id": "gpt2", "name": "nanoGPT 风格", "family": "GPT-2", "description": "学习式位置嵌入，适合小规模文本生成实验。"},
    {"id": "bert", "name": "BERT", "family": "BertLMHeadModel", "description": "因果解码模式，预测下一个词元，不执行双向掩码训练。"},
    {"id": "llama", "name": "Llama", "family": "LlamaForCausalLM", "description": "旋转位置编码、RMSNorm 和门控前馈层，适合比较现代解码器结构。"},
    {"id": "bert_mlm", "name": "BERT 双向编码器", "family": "BertForMaskedLM", "description": "掩码语言建模，根据左右上下文还原被遮盖的词元。"},
]
ENGINES = {item["id"]: item["family"] for item in ARCHITECTURES} | {"qwen2": "Qwen2ForCausalLM"}


def dataset_for(root: Path, asset: dict | None) -> Path:
    if not asset or "path" not in asset:
        raise ValueError("Select a prepared dataset asset version")
    return artifact_path(root, asset["path"])


def model_dimensions(config):
    arch = config.get("architecture", "gpt2")
    if not isinstance(arch, str) or arch not in ENGINES:
        raise ValueError("不支持的模型架构")
    unknown = config.keys() - {"architecture", "shape", "vocab_size", "sequence_length",
                               "text_field", "gallery_id", "gallery_version"}
    if unknown:
        raise ValueError(f"Unknown prepare-model options: {', '.join(sorted(unknown))}")
    options = config.get("shape", {})
    if not isinstance(options, dict) or set(options) - {"n_layer", "n_embd", "n_head", "n_positions"}:
        raise ValueError("shape must contain only n_layer, n_embd, n_head or n_positions")
    layers = dimension(options, "n_layer", 6, 1, 24)
    hidden = dimension(options, "n_embd", 384, 32, 1024)
    heads = dimension(options, "n_head", 6, 1, 16)
    context = dimension(options, "n_positions", 256, 16, 4096)
    vocab = dimension(config, "vocab_size", 8192, 263 if arch == "bert_mlm" else 260, 65536)
    sequence_length = dimension(config, "sequence_length", min(128, context), 8, context)
    if hidden % heads:
        raise ValueError("n_embd must be divisible by n_head")
    if arch in {"llama", "qwen2"} and (hidden // heads) % 2:
        raise ValueError("旋转位置编码要求每个注意力头的维度为偶数")
    return arch, layers, hidden, heads, context, vocab, sequence_length


def prepare_model(root: Path, output: Path, config: dict, dataset_asset: dict | None) -> dict:
    from tokenizers import Tokenizer, decoders, models, pre_tokenizers, trainers
    from transformers import BertConfig, GPT2Config, LlamaConfig, PreTrainedTokenizerFast

    dataset = dataset_for(root, dataset_asset)
    train_file = dataset / "train.jsonl"
    field = config.get("text_field", "text")
    arch, layers, hidden, heads, context, vocab, sequence_length = model_dimensions(config)

    def training_text():
        with train_file.open(encoding="utf-8") as source:
            for row, line in enumerate(source, 1):
                value = json.loads(line).get(field)
                if not isinstance(value, str) or not value:
                    raise ValueError(f"Training row {row} must contain nonempty text in {field!r}")
                yield value

    masked = arch == "bert_mlm"
    objective = "masked_lm" if masked else "causal_lm"
    special = {"cls_token": "[CLS]", "sep_token": "[SEP]", "mask_token": "[MASK]"} if masked else {}
    backend = Tokenizer(models.BPE(unk_token="<unk>"))
    backend.pre_tokenizer = pre_tokenizers.ByteLevel(add_prefix_space=False)
    backend.decoder = decoders.ByteLevel()
    backend.train_from_iterator(training_text(), trainer=trainers.BpeTrainer(
        vocab_size=vocab, initial_alphabet=pre_tokenizers.ByteLevel.alphabet(),
        special_tokens=[*SPECIAL_TOKENS, *special.values()], show_progress=False,
    ))
    if masked:
        from tokenizers.processors import TemplateProcessing
        backend.post_processor = TemplateProcessing(single="[CLS] $A [SEP]", pair="[CLS] $A [SEP] $B:1 [SEP]:1",
            special_tokens=[(token, backend.token_to_id(token)) for token in ("[CLS]", "[SEP]")])
    tokenizer = PreTrainedTokenizerFast(
        tokenizer_object=backend, model_max_length=context, model_input_names=CAUSAL_MODEL_INPUTS, pad_token="<pad>",
        bos_token="<bos>", eos_token="<eos>", unk_token="<unk>", **special,
    )
    common = dict(vocab_size=len(tokenizer), bos_token_id=tokenizer.bos_token_id,
                  eos_token_id=tokenizer.eos_token_id, pad_token_id=tokenizer.pad_token_id,
                  tie_word_embeddings=True)
    block = dict(hidden_size=hidden, num_hidden_layers=layers, num_attention_heads=heads,
                 max_position_embeddings=context, intermediate_size=4 * hidden)
    # The CPU preparation image has no torch. Count shared token embeddings once.
    parameter_count = (len(tokenizer) + context) * hidden + layers * (12 * hidden**2 + 13 * hidden)
    if arch in {"bert", "bert_mlm"}:
        model = BertConfig(**common, **block, is_decoder=not masked, add_cross_attention=False,
                           architectures=[ENGINES[arch]])
        parameter_count += hidden**2 + 7 * hidden + len(tokenizer)
    elif arch in {"llama", "qwen2"}:
        from transformers import Qwen2Config
        cls = LlamaConfig if arch == "llama" else Qwen2Config
        model = cls(**common, **block, num_key_value_heads=heads)
        parameter_count = len(tokenizer) * hidden + layers * (16 * hidden**2 + 2 * hidden) + hidden
        if arch == "qwen2":
            parameter_count += layers * 3 * hidden  # Q/K/V biases
    else:
        model = GPT2Config(**common, n_layer=layers, n_embd=hidden, n_head=heads, n_positions=context)
        parameter_count += 2 * hidden
    bundle = output / "initialization"
    tokenizer.save_pretrained(bundle)
    model.save_pretrained(bundle)

    cache = output / ("masked-samples" if masked else "causal-samples")
    cache.mkdir()
    splits = {}
    for split in ("train", "validation", "test"):
        stats = {"documents": 0, "longest_document_tokens": 0, "documents_longer_than_sequence": 0}

        def encode(text):
            ids = tokenizer.encode(text, add_special_tokens=False, verbose=False)
            length = len(ids) + (2 if masked else 1)
            stats["documents"] += 1
            stats["longest_document_tokens"] = max(stats["longest_document_tokens"], length)
            stats["documents_longer_than_sequence"] += int(length > sequence_length)
            return ids

        rows = load_rows(dataset / f"{split}.jsonl")
        if masked:
            from traincloud.masked_lm import encoder_samples
            samples = encoder_samples(rows, encode, tokenizer, sequence_length, field)
        else:
            samples = causal_samples(rows, encode, tokenizer.eos_token_id, sequence_length, field)
        if split == "train" and not samples:
            raise ValueError("The selected dataset produces no usable training sequences")
        with (cache / f"{split}.jsonl").open("w", encoding="utf-8") as stream:
            for sample in samples:
                stream.write(json.dumps({"input_ids": sample["input_ids"]}) + "\n")
        splits[split] = {**stats, "samples": len(samples), "packed_tokens": sum(len(row["input_ids"]) for row in samples)}

    preflight = output / "preflight.json"
    write_json(preflight, {"dataset": dataset.relative_to(root).as_posix(), "text_field": field, "objective": objective,
                           "sequence_length": sequence_length, "parameter_count": parameter_count,
                           "tokenizer_vocab_size": len(tokenizer), "model_context_length": context,
                           "splits": splits})
    return {"model_config": bundle.relative_to(root).as_posix(), "architecture": arch, "objective": objective,
            "vocab_size": len(tokenizer), "context_length": context, "initialization": "from-config",
            "parameters": parameter_count, "preflight": preflight.relative_to(root).as_posix(),
            "sample_cache": cache.relative_to(root).as_posix(), "sample_sequence_length": sequence_length,
            "dataset_preflight": splits}


def dimension(source: dict, key: str, default: int, minimum: int, maximum: int) -> int:
    value = source.get(key, default)
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"{key} must be an integer between {minimum} and {maximum}")
    return value
