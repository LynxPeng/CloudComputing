"""Evaluate a selected model version and export its portable HF bundle."""

import math
import os
import tarfile

from traincloud.artifacts import write_json
from traincloud.model_import import MODEL_FILE
from traincloud.prepare_model import dataset_for, dimension
from traincloud.training import select_model
from traincloud.training_samples import causal_samples, load_rows, text_field


def evaluate(root, output, request):
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer

    options, upstream = request["config"], request["upstream"]
    inputs = request.get("inputs", {})
    dataset = dataset_for(root, options, upstream, inputs.get("dataset"))
    split = options.get("split", "test")
    if split not in {"train", "validation", "test"}:
        raise ValueError("split must be train, validation or test")
    rows = list(load_rows(dataset / f"{split}.jsonl"))
    if not rows:
        raise ValueError(f"The selected {split} split is empty")
    model_path, _, model_run = select_model(root, options, upstream, asset=inputs.get("model"))
    device = "cpu" if os.getenv("TRAIN_DEVICE") == "cpu" else "cuda"
    metric = options.get("metric", "perplexity")
    if metric not in {"perplexity", "exact_match"}:
        raise ValueError("metric must be perplexity or exact_match")

    def score(path):
        model = AutoModelForCausalLM.from_pretrained(path, local_files_only=True, trust_remote_code=False)
        model = model.to(device).eval()
        tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True, trust_remote_code=False)
        if tokenizer.eos_token_id is None:
            raise ValueError("Evaluation requires an EOS token")
        context = min(4096, getattr(model.config, "max_position_embeddings", 4096))
        def encode(text):
            return tokenizer.encode(text, add_special_tokens=False, verbose=False)

        with torch.inference_mode():
            if metric == "perplexity":
                length = dimension(options, "sequence_length", min(128, context), 2, context)
                examples = causal_samples(rows, encode, tokenizer.eos_token_id, length,
                                          options.get("text_field", "text"))
                scored, nll = 0, 0.0
                for item in examples:
                    ids = torch.tensor([item["input_ids"]], device=device)
                    num_targets = ids.shape[1] - 1
                    nll += model(input_ids=ids, labels=ids).loss.item() * num_targets
                    scored += num_targets
                if not scored or not math.isfinite(nll):
                    raise ValueError("No finite likelihood could be calculated")
                mean = nll / scored
                return {"mean_nll": mean, "perplexity": math.exp(mean), "scored_tokens": scored}

            generated = dimension(options, "max_new_tokens", min(16, context - 1), 1, context - 1)
            template = options.get("prompt_template", "{prompt}\n")
            if template.count("{prompt}") != 1:
                raise ValueError("prompt_template must contain exactly one {prompt}")
            correct = 0
            for number, row in enumerate(rows, 1):
                prompt = template.replace("{prompt}", text_field(row, "prompt", number))
                target = text_field(row, options.get("target_field", "completion"), number)
                ids = torch.tensor([encode(prompt)[-(context - generated):]], device=device)
                if not ids.numel():
                    raise ValueError(f"No encodable prompt on row {number}")
                output_ids = model.generate(ids, attention_mask=torch.ones_like(ids), max_new_tokens=generated,
                                            do_sample=False, pad_token_id=tokenizer.eos_token_id)
                decoded = tokenizer.decode(output_ids[0, ids.shape[1]:], skip_special_tokens=True).strip()
                correct += decoded == target.strip()
            return {"exact_match": correct / len(rows), "correct": correct, "samples": len(rows)}

    summary = {"metric": metric, "split": split, "dataset": dataset.relative_to(root).as_posix(),
               "model_run_id": model_run, "metrics": score(model_path)}
    if "baseline" in inputs:
        baseline_path, _, baseline_id = select_model(root, {}, [], asset=inputs["baseline"])
        summary["baseline"] = {"model_run_id": baseline_id, "metrics": score(baseline_path)}
    elif "baseline_model_run_id" in options:
        baseline_path, _, baseline_run = select_model(root, {"model_run_id": options["baseline_model_run_id"],
                                                             "model_attempt": options.get("baseline_model_attempt", 1)}, [])
        summary["baseline"] = {"model_run_id": baseline_run, "metrics": score(baseline_path)}
    report = output / "report.json"
    write_json(report, summary)
    package = output / "model.tar.gz"
    pending = package.with_suffix(".tmp")
    with tarfile.open(pending, "w:gz") as archive:
        for item in sorted(model_path.iterdir()):
            if item.is_file() and not item.is_symlink() and MODEL_FILE.fullmatch(item.name):
                archive.add(item, arcname=f"model/{item.name}")
        archive.add(report, arcname="report.json")
    pending.replace(package)
    return {"export": package.relative_to(root).as_posix(), "report": report.relative_to(root).as_posix(), **summary}
