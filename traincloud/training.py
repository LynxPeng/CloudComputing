"""PyTorch execution for causal pretraining, continued training and SFT."""

import json
import math
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID

from traincloud.artifacts import artifact_path, run_directory, snapshot_checkpoint, write_json
from traincloud.prepare_model import dataset_for, dimension
from traincloud.training_samples import causal_samples, instruction_samples, load_rows


def budget(name, configured):
    limit = os.getenv(name)
    if limit is not None and configured > int(limit):
        raise ValueError(f"Requested {configured} exceeds the deployment limit {name}={limit}")


def select_model(root, config, upstream, *, allow_initialize=False, asset=None):
    if asset is not None:
        initialize = asset["format"] == "model_config"
        if initialize and not allow_initialize:
            raise ValueError("This stage requires a trained model")
        return artifact_path(root, asset["path"]), initialize, asset["id"]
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


def is_complete_checkpoint(path):
    required = {"trainer_state.json", "optimizer.pt", "scheduler.pt", "rng_state.pth", "commit.json"}
    return (path.is_dir() and path.name.removeprefix("checkpoint-").isdigit()
            and all((path / name).is_file() for name in required)
            and ((path / "model.safetensors").is_file() or (path / "model.safetensors.index.json").is_file()))


def complete_checkpoint(directory):
    available = [path for path in directory.glob("checkpoint-*") if is_complete_checkpoint(path)]
    return max(available, key=lambda path: int(path.name.removeprefix("checkpoint-")), default=None)


def training_recorder(output, checkpoints, publish=False):
    import torch
    from transformers import TrainerCallback

    class Recorder(TrainerCallback):
        def on_train_begin(self, args, state, control, **kwargs):
            self.started = time.monotonic()
            self.peak_allocated = 0
            self.first_step = None
            self.sample = {}
            self.sample_step = None
            self.last_log_time = self.started
            self.last_log_step = state.global_step
            self.last_tokens = getattr(state, 'num_input_tokens_seen', 0)
            if args.device.type == 'cuda':
                torch.cuda.reset_peak_memory_stats(args.device)

        def on_step_begin(self, args, state, control, **kwargs):
            self.step_started = time.monotonic()

        def on_pre_optimizer_step(self, args, state, control, model=None, optimizer=None, **kwargs):
            # HF calls this after clipping and before optimizer.step/zero_grad.
            step = state.global_step + 1
            if not getattr(state, 'is_world_process_zero', True) or step % args.logging_steps:
                return
            self.sample_step = step
            self.sample = {}
            with torch.no_grad():
                weights, grads = [], []
                for parameter in model.parameters():
                    if not parameter.requires_grad:
                        continue
                    weights.append(parameter.detach())
                    if parameter.grad is not None:
                        grads.append(parameter.grad.detach())

                def statistics(tensors):
                    # Reduce each tensor on device; never copy complete gradients to CPU.
                    count = sum(t.numel() for t in tensors)
                    squares, maxima, zeros, nonfinite = [], [], [], []
                    for tensor in tensors:
                        value = tensor.float()
                        squares.append(value.square().sum())
                        maxima.append(value.abs().max())
                        zeros.append((value == 0).sum())
                        nonfinite.append((~torch.isfinite(value)).sum())
                    norm = torch.stack(squares).sum().sqrt().item()
                    return norm, norm / math.sqrt(count), torch.stack(maxima).max().item(), torch.stack(zeros).sum().item() / count, torch.stack(nonfinite).sum().item() / count

                if weights:
                    norm, rms, *_ = statistics(weights)
                    self.sample.update(parameter_norm=norm, parameter_rms=rms)
                if grads:
                    norm, rms, maximum, zero, invalid = statistics(grads)
                    self.sample.update(grad_norm_post_clip=norm, grad_rms=rms,
                                       grad_abs_max=maximum, grad_zero_fraction=zero,
                                       grad_nonfinite_fraction=invalid)
                if optimizer is not None:
                    for i, group in enumerate(optimizer.param_groups):
                        self.sample[f'learning_rate/group_{i}'] = float(group['lr'])
                    self.sample['learning_rate_used'] = float(optimizer.param_groups[0]['lr'])

        def on_step_end(self, args, state, control, **kwargs):
            if self.first_step is None:
                self.first_step = state.global_step
            if self.sample_step == state.global_step:
                self.sample['step_seconds'] = time.monotonic() - self.step_started

        def on_log(self, args, state, control, logs=None, **kwargs):
            if not getattr(state, 'is_world_process_zero', True):
                return
            values = {key: value for key, value in (logs or {}).items() if type(value) in (int, float)}
            now = time.monotonic()
            if 'loss' in values:
                if self.sample_step == state.global_step:
                    values.update(self.sample)
                interval = now - self.last_log_time
                if interval > 0:
                    values['steps_per_second'] = (state.global_step - self.last_log_step) / interval
                    tokens = values.get('num_tokens', getattr(state, 'num_input_tokens_seen', 0))
                    if tokens > self.last_tokens:
                        values['tokens_per_second'] = (tokens - self.last_tokens) / interval
                    self.last_tokens = tokens
                self.last_log_time, self.last_log_step = now, state.global_step
                self.sample = {}
            record = {"event": "metric", "step": state.global_step, **values,
                      "timestamp": datetime.now(timezone.utc).isoformat(),
                      "elapsed_seconds": round(now - self.started, 4)}
            if args.device.type == "cuda":
                self.peak_allocated = max(self.peak_allocated, torch.cuda.max_memory_allocated(args.device))
                record["gpu_peak_allocated_bytes"] = self.peak_allocated
                record['gpu_allocated_bytes'] = torch.cuda.memory_allocated(args.device)
                record['gpu_reserved_bytes'] = torch.cuda.memory_reserved(args.device)
            invalid = [key for key, value in record.items() if isinstance(value, float) and not math.isfinite(value)]
            for key in invalid:
                record[key] = None
            if invalid:
                record['invalid_metrics'] = invalid
            with (output / "metrics.jsonl").open("a", encoding="utf-8") as stream:
                stream.write(json.dumps(record, allow_nan=False) + "\n")
            print(json.dumps(record, allow_nan=False), flush=True)

        def on_save(self, args, state, control, **kwargs):
            path = checkpoints / f"checkpoint-{state.global_step}"
            write_json(path / "commit.json", {"step": state.global_step})
            if publish and is_complete_checkpoint(path):
                snapshot_checkpoint(path, output / "published-checkpoints")

    return Recorder()


def run_training(root, output, request):
    import torch
    from transformers import (AutoConfig, AutoModelForCausalLM, AutoTokenizer, Trainer,
                              TrainingArguments, set_seed)

    config, upstream, stage = request["config"], request["upstream"], request["stage"]
    from traincloud.training_config import validate_training, trainer_options
    validate_training(stage, config)
    use_cpu = os.getenv("TRAIN_DEVICE") == "cpu"
    if not use_cpu and not torch.cuda.is_available():
        raise RuntimeError("A CUDA device must be available for GPU training")
    set_seed(dimension(config, "seed", 42, 0, 2**31 - 1))
    inputs = request.get("inputs", {})
    source, random_init, parent = select_model(root, config, upstream, allow_initialize=stage == "pretrain",
                                               asset=inputs.get("model"))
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
    dataset = dataset_for(root, config, upstream, inputs.get("dataset"))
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
            if config.get('chat_template'):
                rows = list(rows)
                if any('messages' not in row for row in rows):
                    raise ValueError('An explicit chat_template requires a messages dataset for SFT')
            return instruction_samples(rows, encode, tokenizer.eos_token_id, context,
                                       config.get("prompt_template", "{prompt}\n"),
                                       render_messages if tokenizer.chat_template and 'prompt_template' not in config else None)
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
    args = TrainingArguments(output_dir=str(checkpoints), use_cpu=use_cpu,
                             **trainer_options(stage, config, has_validation=bool(validation)))
    recorder = training_recorder(output, checkpoints, request.get("publish_checkpoints", False))
    trainer = Trainer(model=model, processing_class=tokenizer, args=args, data_collator=collate,
                      train_dataset=train, eval_dataset=validation or None,
                      callbacks=[recorder])
    effective = record_effective_config(output, trainer, config, sequence_length=context,
                                       train_samples=len(train), validation_samples=len(validation),
                                       text_field=text_field if stage != 'sft' else None,
                                       prompt_template=config.get('prompt_template', '{prompt}\n') if stage == 'sft' else None,
                                       chat_template=tokenizer.chat_template if stage == 'sft' and 'prompt_template' not in config else None)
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
            "first_step": recorder.first_step, "parameters": model.num_parameters(), "effective_config": effective,
            "metrics": (output / "metrics.jsonl").relative_to(root).as_posix(),
            "sample_source": "prepared_cache" if cache is not None else "tokenized_on_worker",
            "device": "cpu" if use_cpu else torch.cuda.get_device_name(0)}


def record_effective_config(output, trainer, requested, **data):
    trainer.create_optimizer()
    effective = {'requested': requested, 'trainer_arguments': trainer.args.to_dict(), 'data': data,
                 'optimizer': type(trainer.optimizer).__name__,
                 'optimizer_groups': [{k: v for k, v in group.items() if k != 'params'}
                                      for group in trainer.optimizer.param_groups]}
    write_json(output / 'effective-training-config.json', effective)
    return effective
