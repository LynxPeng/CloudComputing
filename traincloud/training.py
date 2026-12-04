"""PyTorch execution for causal pretraining, continued training and SFT."""

import json
import math
import os
import time
from pathlib import Path
from uuid import UUID

from traincloud.artifacts import run_directory, write_json
from traincloud.prepare_model import dataset_for, dimension
from traincloud.training_samples import causal_samples, instruction_samples, load_rows


def budget(name, configured):
    limit = os.getenv(name)
    if limit is not None and configured > int(limit):
        raise ValueError(f"Requested {configured} exceeds the deployment limit {name}={limit}")


def artifact_path(root, relative):
    path = (root / relative).resolve()
    if not path.is_relative_to(root.resolve()):
        raise ValueError("Artifact refers to a path outside the shared volume")
    return path


def select_model(root, config, upstream, *, allow_initialize=False):
    if "model_asset_id" in config:
        if "model_run_id" in config:
            raise ValueError("Choose either an imported model or a model run")
        key = UUID(config["model_asset_id"])
        path = root / "models" / str(key)
        if not path.is_dir():
            raise ValueError("Imported model does not exist")
        return path, False, str(key)
    if "model_run_id" in config:
        attempt = dimension(config, "model_attempt", 1, 1, 999999)
        run_id = UUID(config["model_run_id"])
        result = json.loads((run_directory(root, run_id, attempt) / "result.json").read_text(encoding="utf-8"))
        candidates = [(str(run_id), result)]
    else:
        candidates = [(item["id"], item["result"]) for item in reversed(upstream)]
    for run_id, candidate in candidates:
        if "model" in candidate:
            return artifact_path(root, candidate["model"]), False, run_id
        if allow_initialize and "model_config" in candidate:
            return artifact_path(root, candidate["model_config"]), True, run_id
    raise ValueError("Choose a model run or supply an upstream model stage")


def complete_checkpoint(directory):
    required = {"trainer_state.json", "optimizer.pt", "scheduler.pt", "rng_state.pth", "commit.json"}
    available = [path for path in directory.glob("checkpoint-*")
                 if path.is_dir() and path.name.removeprefix("checkpoint-").isdigit()
                 and all((path / name).is_file() for name in required)
                 and ((path / "model.safetensors").is_file() or (path / "model.safetensors.index.json").is_file())]
    return max(available, key=lambda path: int(path.name.removeprefix("checkpoint-")), default=None)


def training_recorder(output, checkpoints):
    import torch
    from transformers import TrainerCallback

    class Recorder(TrainerCallback):
        def on_train_begin(self, args, state, control, **kwargs):
            self.started = time.monotonic()
            self.peak_allocated = 0

        def on_log(self, args, state, control, logs=None, **kwargs):
            values = {key: value for key, value in (logs or {}).items()
                      if isinstance(value, (int, float)) and math.isfinite(value)}
            record = {"event": "metric", "step": state.global_step, **values,
                      "elapsed_seconds": round(time.monotonic() - self.started, 4)}
            if args.device.type == "cuda":
                self.peak_allocated = max(self.peak_allocated, torch.cuda.max_memory_allocated(args.device))
                record["gpu_peak_allocated_bytes"] = self.peak_allocated
            with (output / "metrics.jsonl").open("a", encoding="utf-8") as stream:
                stream.write(json.dumps(record) + "\n")
            print(json.dumps(record), flush=True)

        def on_save(self, args, state, control, **kwargs):
            write_json(checkpoints / f"checkpoint-{state.global_step}" / "commit.json", {"step": state.global_step})

    return Recorder()


def run_training(root, output, request):
    import torch
    from transformers import (AutoConfig, AutoModelForCausalLM, AutoTokenizer, Trainer,
                              TrainingArguments, set_seed)

    config, upstream, stage = request["config"], request["upstream"], request["stage"]
    use_cpu = os.getenv("TRAIN_DEVICE") == "cpu"
    if not use_cpu and not torch.cuda.is_available():
        raise RuntimeError("A CUDA device must be available for GPU training")
    set_seed(dimension(config, "seed", 42, 0, 2**31 - 1))
    source, random_init, parent = select_model(root, config, upstream, allow_initialize=stage == "pretrain")
    tokenizer = AutoTokenizer.from_pretrained(source, local_files_only=True, trust_remote_code=False)
    if tokenizer.eos_token_id is None:
        raise ValueError("The tokenizer must define an EOS token")
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token
    if random_init:
        model_config = AutoConfig.from_pretrained(source, local_files_only=True, trust_remote_code=False)
        model = AutoModelForCausalLM.from_config(model_config, trust_remote_code=False)
    else:
        model = AutoModelForCausalLM.from_pretrained(source, local_files_only=True, trust_remote_code=False)
    budget("MAX_MODEL_PARAMETERS", model.num_parameters())
    model.config.use_cache = False
    model_limit = min(4096, getattr(model.config, "max_position_embeddings", 4096))
    context = dimension(config, "sequence_length", min(128, model_limit), 8, model_limit)
    budget("MAX_SEQUENCE_LENGTH", context)
    batch_size = dimension(config, "batch_size", 1, 1, 32)
    budget("MAX_TRAIN_BATCH_SIZE", batch_size)
    dataset = dataset_for(root, config, upstream)
    text_field = config.get("text_field", "text")
    cache = None
    if random_init and (preflight_file := source.parent / "preflight.json").is_file():
        preflight = json.loads(preflight_file.read_text(encoding="utf-8"))
        if (preflight["dataset"], preflight["sequence_length"], preflight["text_field"]) == (
            dataset.relative_to(root).as_posix(), context, text_field,
        ):
            cache = source.parent / "causal-samples"

    def encode(text):
        return tokenizer.encode(text, add_special_tokens=False, verbose=False)

    def render_messages(messages, row_number):
        if (not isinstance(messages, list) or len(messages) < 2 or not isinstance(messages[-1], dict)
                or messages[-1].get("role") != "assistant" or not isinstance(messages[-1].get("content"), str)
                or not messages[-1]["content"].strip()):
            raise ValueError(f"Row {row_number} must end with an assistant response")
        prefix = tokenizer.apply_chat_template(messages[:-1], tokenize=False, add_generation_prompt=True)
        return prefix, messages[-1]["content"]

    if "chat_template" in config:
        tokenizer.chat_template = config["chat_template"]

    def samples(split):
        if cache is not None:
            return [{**row, "labels": row["input_ids"]} for row in load_rows(cache / f"{split}.jsonl")]
        rows = load_rows(dataset / f"{split}.jsonl")
        if stage == "sft":
            return instruction_samples(rows, encode, tokenizer.eos_token_id, context,
                                       config.get("prompt_template", "{prompt}\n"),
                                       render_messages if tokenizer.chat_template else None)
        return causal_samples(rows, encode, tokenizer.eos_token_id, context, text_field)

    train, validation = samples("train"), samples("validation")
    if not train:
        raise ValueError("No usable training sequences")

    def collate(batch):
        length = max(len(item["input_ids"]) for item in batch)
        def pad(values, value):
            return values + [value] * (length - len(values))
        return {"input_ids": torch.tensor([pad(item["input_ids"], tokenizer.pad_token_id) for item in batch]),
                "attention_mask": torch.tensor([pad([1] * len(item["input_ids"]), 0) for item in batch]),
                "labels": torch.tensor([pad(item["labels"], -100) for item in batch])}

    steps = dimension(config, "steps", 20, 1, 200000)
    learning_rate = float(config.get("learning_rate", 3e-4))
    if not math.isfinite(learning_rate) or not 0 < learning_rate <= 1:
        raise ValueError("learning_rate must be finite and in (0, 1]")
    save_steps = dimension(config, "save_steps", min(steps, 10), 1, steps)
    checkpoints = output / "checkpoints"
    args = TrainingArguments(
        output_dir=str(checkpoints), max_steps=steps, use_cpu=use_cpu,
        per_device_train_batch_size=batch_size,
        per_device_eval_batch_size=1,
        gradient_accumulation_steps=dimension(config, "gradient_accumulation", 1, 1, 128),
        learning_rate=learning_rate, save_strategy="steps", save_steps=save_steps, save_total_limit=2,
        logging_steps=1, disable_tqdm=True, report_to=[], save_safetensors=True,
        eval_strategy="steps" if validation else "no", eval_steps=save_steps,
        seed=dimension(config, "seed", 42, 0, 2**31 - 1),
        bf16=config.get("bf16", False), skip_memory_metrics=False,
        include_tokens_per_second=True, include_num_input_tokens_seen=True,
    )
    trainer = Trainer(model=model, processing_class=tokenizer, args=args, data_collator=collate,
                      train_dataset=train, eval_dataset=validation or None,
                      callbacks=[training_recorder(output, checkpoints)])
    restore = request.get("resume_checkpoint")
    trainer.train(resume_from_checkpoint=str(artifact_path(root, restore)) if restore else None)
    bundle = output / "model"
    model.config.use_cache = True
    trainer.save_model(bundle)
    tokenizer.save_pretrained(bundle)
    checkpoint = complete_checkpoint(checkpoints)
    if checkpoint is None:
        raise RuntimeError("Training finished without a complete checkpoint")
    return {"model": bundle.relative_to(root).as_posix(), "parent_model_run_id": parent,
            "checkpoint": checkpoint.relative_to(root).as_posix(), "steps": trainer.state.global_step,
            "parameters": model.num_parameters(), "metrics": (output / "metrics.jsonl").relative_to(root).as_posix(),
            "sample_source": "prepared_cache" if cache is not None else "tokenized_on_worker",
            "device": "cpu" if use_cpu else torch.cuda.get_device_name(0)}
