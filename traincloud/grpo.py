"""Run TRL GRPO with local model versions and configurable rewards."""

import math
import os

from traincloud.prepare_model import dataset_for, dimension
from traincloud.rewards import build_rewards, record_rollouts
from traincloud.training import (artifact_path, budget, complete_checkpoint, select_model,
                                 training_recorder)
from traincloud.training_samples import load_rows


def run_grpo(root, output, request):
    import torch
    from datasets import Dataset
    from transformers import AutoModelForCausalLM, AutoTokenizer, set_seed
    from trl import GRPOConfig, GRPOTrainer

    options, upstream = request["config"], request["upstream"]
    use_cpu = os.getenv("TRAIN_DEVICE") == "cpu"
    if not use_cpu and not torch.cuda.is_available():
        raise RuntimeError("A CUDA device must be available for GRPO")
    seed = dimension(options, "seed", 42, 0, 2**31 - 1)
    set_seed(seed)
    model_path, _, parent = select_model(root, options, upstream)
    model = AutoModelForCausalLM.from_pretrained(model_path, local_files_only=True, trust_remote_code=False)
    budget("MAX_MODEL_PARAMETERS", model.num_parameters())
    tokenizer = AutoTokenizer.from_pretrained(model_path, local_files_only=True, trust_remote_code=False)
    if tokenizer.eos_token_id is None:
        raise ValueError("GRPO requires an EOS token")
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token
    tokenizer.padding_side = "left"
    if "chat_template" in options:
        tokenizer.chat_template = options["chat_template"]
    model.config.pad_token_id = tokenizer.pad_token_id
    model.generation_config.pad_token_id = tokenizer.pad_token_id

    dataset_dir = dataset_for(root, options, upstream)
    prompt_field = options.get("prompt_field", "prompt")
    rows = []
    for number, row in enumerate(load_rows(dataset_dir / "train.jsonl"), 1):
        prompt = row.get(prompt_field)
        if isinstance(prompt, str) and prompt.strip():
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
    batch = dimension(options, "batch_size", generations, 1, 32)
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
        output_dir=str(checkpoints), max_steps=steps, use_cpu=use_cpu, bf16=options.get("bf16", False),
        optim="adamw_torch", gradient_checkpointing=False,
        per_device_train_batch_size=batch, gradient_accumulation_steps=accumulate,
        num_generations=generations, max_prompt_length=prompt_length, max_completion_length=completion_length,
        learning_rate=learning_rate, beta=beta, temperature=temperature, top_p=top_p, seed=seed,
        reward_weights=weights, loss_type=options.get("loss_type", "grpo"), use_vllm=False,
        save_strategy="steps", save_steps=dimension(options, "save_steps", min(steps, 5), 1, steps),
        save_total_limit=2, logging_steps=1, disable_tqdm=True, report_to=[],
    )
    rollouts = output / "rollouts.jsonl"
    trainer = GRPOTrainer(model=model, args=arguments, processing_class=tokenizer,
                          train_dataset=Dataset.from_list(rows), reward_funcs=record_rollouts(rewards, rollouts),
                          callbacks=[training_recorder(output, checkpoints)])
    restore = request.get("resume_checkpoint")
    trainer.train(resume_from_checkpoint=str(artifact_path(root, restore)) if restore else None)
    bundle = output / "model"
    trainer.save_model(bundle)
    tokenizer.save_pretrained(bundle)
    checkpoint = complete_checkpoint(checkpoints)
    if checkpoint is None:
        raise RuntimeError("GRPO finished without a complete checkpoint")
    return {"model": bundle.relative_to(root).as_posix(), "parent_model_run_id": parent,
            "checkpoint": checkpoint.relative_to(root).as_posix(), "steps": trainer.state.global_step,
            "parameters": model.num_parameters(), "metrics": (output / "metrics.jsonl").relative_to(root).as_posix(),
            "rollouts": rollouts.relative_to(root).as_posix() if rollouts.is_file() else None,
            "device": "cpu" if use_cpu else torch.cuda.get_device_name(0)}
