"""Run TRL GRPO with local model versions and configurable rewards."""

import math
import os

from traincloud.prepare_model import dataset_for, dimension
from traincloud.rewards import build_rewards, record_rollouts
from traincloud.artifacts import artifact_path, latest_checkpoint
from traincloud.training import budget, select_model, training_recorder
from traincloud.training_samples import load_causal_tokenizer, load_rows


def run_grpo(root, output, request):
    import torch
    from datasets import Dataset
    from transformers import AutoConfig, AutoModelForCausalLM, set_seed
    from traincloud.masked_lm import check_objective, objective
    from trl import GRPOConfig, GRPOTrainer

    options = request["config"]
    from traincloud.training_config import validate_training, trainer_options
    from traincloud.training import record_effective_config
    validate_training('grpo', options)
    use_cpu = os.getenv("TRAIN_DEVICE") == "cpu"
    if not use_cpu and not torch.cuda.is_available():
        raise RuntimeError("A CUDA device must be available for GRPO")
    seed = dimension(options, "seed", 42, 0, 2**31 - 1)
    set_seed(seed)
    inputs = request["inputs"]
    model_path, _, parent = select_model(root, inputs.get("model"))
    goal = objective(AutoConfig.from_pretrained(model_path, local_files_only=True, trust_remote_code=False).to_dict())
    check_objective(goal, "grpo", options)
    model = AutoModelForCausalLM.from_pretrained(model_path, local_files_only=True, trust_remote_code=False)
    budget("MAX_MODEL_PARAMETERS", model.num_parameters())
    tokenizer = load_causal_tokenizer(model_path)
    if tokenizer.eos_token_id is None:
        raise ValueError("GRPO requires an EOS token")
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token
    tokenizer.padding_side = "left"
    if "chat_template" in options:
        tokenizer.chat_template = options["chat_template"]
    model.config.pad_token_id = tokenizer.pad_token_id
    model.generation_config.pad_token_id = tokenizer.pad_token_id

    dataset_dir = dataset_for(root, inputs.get("dataset"))
    prompt_field = options.get("prompt_field", "prompt")
    rows = []
    for number, row in enumerate(load_rows(dataset_dir / "train.jsonl"), 1):
        prompt = row.get(prompt_field)
        if isinstance(prompt, str) and prompt.strip():
            if options.get('chat_template'):
                raise ValueError('An explicit chat_template requires conversational prompts for GRPO')
            normalized = prompt
        elif isinstance(prompt, list) and prompt and tokenizer.chat_template:
            normalized = tokenizer.apply_chat_template(prompt, tokenize=False, add_generation_prompt=True)
        else:
            raise ValueError(f"Invalid GRPO prompt on row {number}")
        if set(row) & {"completions", "completion_ids", "trainer_state", "prompts", "parameters"}:
            raise ValueError(f"Reserved GRPO column on row {number}")
        rows.append({**row, "prompt": normalized})
    if not rows:
        raise ValueError("GRPO requires training prompts")

    rewards, weights = build_rewards(root, options.get("rewards"))
    generations = dimension(options, "num_generations", 2, 2, 16)
    batch = dimension(options, "batch_size", 2, 1, 32)
    accumulate = dimension(options, "gradient_accumulation", 1, 1, 128)
    budget("MAX_TRAIN_BATCH_SIZE", batch * accumulate)
    if (batch * accumulate) % generations:
        raise ValueError("batch_size * gradient_accumulation must be divisible by num_generations")
    context = min(4096, getattr(model.config, "max_position_embeddings", 4096))
    completion_length = dimension(options, "max_completion_length", min(context // 2, 32), 1, context - 1)
    prompt_length = dimension(options, "max_prompt_length", min(256, context - completion_length),
                              1, context - completion_length)
    budget("MAX_SEQUENCE_LENGTH", prompt_length + completion_length)
    steps = dimension(options, "steps", 10, 1, 200000)
    learning_rate = float(options.get("learning_rate", 1e-5))
    beta = float(options.get("beta", 0.0))
    temperature = float(options.get("temperature", 1.0))
    top_p = float(options.get("top_p", 1.0))
    if not all(map(math.isfinite, (learning_rate, beta, temperature, top_p))) or not (
        0 < learning_rate <= 1 and beta >= 0 and temperature > 0 and 0 < top_p <= 1
    ):
        raise ValueError("Invalid GRPO learning rate, beta, temperature or top_p")
    checkpoints = output / "checkpoints"
    arguments = GRPOConfig(
        output_dir=str(checkpoints), use_cpu=use_cpu,
        max_prompt_length=prompt_length, max_completion_length=completion_length,
        reward_weights=weights, use_vllm=False, **trainer_options('grpo', options),
    )
    rollouts = output / "rollouts.jsonl"
    recorder = training_recorder(output, checkpoints)
    trainer = GRPOTrainer(model=model, args=arguments, processing_class=tokenizer,
                          train_dataset=Dataset.from_list(rows), reward_funcs=record_rollouts(rewards, rollouts),
                          callbacks=[recorder])
    effective = record_effective_config(output, trainer, options, train_samples=len(rows),
                                       prompt_field=prompt_field, reward_weights=weights,
                                       chat_template=tokenizer.chat_template)
    restore = request.get("resume_checkpoint")
    trainer.train(resume_from_checkpoint=str(artifact_path(root, restore)) if restore else None)
    bundle = output / "model"
    trainer.save_model(bundle)
    tokenizer.save_pretrained(bundle)
    checkpoint = latest_checkpoint(output)
    if checkpoint is None:
        raise RuntimeError("GRPO finished without a complete checkpoint")
    return {"model": bundle.relative_to(root).as_posix(), "parent_model_version_id": parent,
            "objective": goal, "training_method": "full",
            "checkpoint": checkpoint.relative_to(root).as_posix(), "steps": trainer.state.global_step,
            "first_step": recorder.first_step, "parameters": model.num_parameters(), "effective_config": effective,
            "metrics": (output / "metrics.jsonl").relative_to(root).as_posix(),
            "rollouts": rollouts.relative_to(root).as_posix() if rollouts.is_file() else None,
            "device": "cpu" if use_cpu else torch.cuda.get_device_name(0)}
