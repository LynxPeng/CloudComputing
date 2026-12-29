"""Evaluate a selected model version and export its portable HF bundle."""

import json
import math
import os
import tarfile
from copy import deepcopy
from itertools import islice
from numbers import Real

from traincloud.artifacts import write_json
from traincloud.evaluation_config import evaluation_options, metric_source
from traincloud.model_import import MODEL_FILE
from traincloud.prepare_model import dataset_for, dimension
from traincloud.training import budget, select_model
from traincloud.training_samples import causal_samples, load_causal_tokenizer, load_rows, text_field


def generated_metrics(options, predictions, references, rows, source=None):
    if source is not None:
        # Only the worker executes the bytes that passed the digest check.
        namespace = {"__name__": "traincloud_metric"}
        exec(compile(source, "<metric>", "exec"), namespace)
        value = namespace[options["function"]](predictions=predictions, references=references,
                                                rows=deepcopy(rows), parameters=deepcopy(options["parameters"]))
        if isinstance(value, bool) or not isinstance(value, Real) or not math.isfinite(value):
            raise ValueError("A metric must return one finite numeric score")
        return {"score": float(value), "samples": len(rows)}
    if options["metric"] != "exact_match":
        from traincloud.text_metrics import score_text
        return {**score_text(options, predictions, references), "samples": len(rows)}
    correct = sum(a == b for a, b in zip(predictions, references, strict=True))
    return {"exact_match": correct / len(rows), "correct": correct, "samples": len(rows)}


def evaluate(root, output, request):
    import torch
    from transformers import AutoConfig, AutoModelForCausalLM, AutoModelForMaskedLM
    from traincloud.masked_lm import check_objective, objective, score_masked

    options = evaluation_options(request["config"])
    inputs = request["inputs"]
    dataset = dataset_for(root, inputs.get("dataset"))
    split, metric = options["split"], options["metric"]
    source = metric_source(root, options) if metric == "python" else None
    path = dataset / f"{split}.jsonl"
    rows = list(islice(load_rows(path), options.get("max_samples")))
    available = len(rows)
    if options.get("max_samples"):
        with path.open("rb") as stream:
            available = sum(1 for line in stream if line.strip())
    if not rows:
        raise ValueError(f"The selected {split} split is empty")
    provenance = dataset / "source.json"
    origin = json.loads(provenance.read_text(encoding="utf8")) if provenance.is_file() else {}
    sample_only = bool(origin.get("sample") or origin.get("truncated", {}).get(split) or available > len(rows))
    benchmark = metric in {"mmlu", "ceval", "gsm8k"}
    model_path, _, model_id = select_model(root, inputs.get("model"))
    device = "cpu" if os.getenv("TRAIN_DEVICE") == "cpu" else "cuda"

    def score(path):
        setup = AutoConfig.from_pretrained(path, local_files_only=True, trust_remote_code=False)
        check_objective(objective(setup.to_dict()), "evaluate", options)
        factory = AutoModelForMaskedLM if metric == "masked_lm" else AutoModelForCausalLM
        model, loading = factory.from_pretrained(path, local_files_only=True, trust_remote_code=False,
                                                 output_loading_info=True)
        if metric == "masked_lm" and loading["missing_keys"]:
            raise ValueError("Missing masked_lm weights")
        budget("MAX_MODEL_PARAMETERS", model.num_parameters())
        model = model.to(device).eval()
        tokenizer = load_causal_tokenizer(path)
        if metric != "masked_lm" and tokenizer.eos_token_id is None:
            raise ValueError("Evaluation requires an EOS token")
        context = min(4096, int(os.getenv("MAX_SEQUENCE_LENGTH", "4096")),
                      getattr(model.config, "max_position_embeddings", 4096))
        def encode(text):
            return tokenizer.encode(text, add_special_tokens=False, verbose=False)

        with torch.inference_mode():
            if benchmark:
                from traincloud.benchmarks import score_benchmark
                return score_benchmark(model, tokenizer, encode, dataset, rows, origin, options, context, device)
            if metric == "masked_lm":
                return score_masked(model, tokenizer, rows, encode, context, options, device)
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
            predictions, references = [], []
            for number, row in enumerate(rows, 1):
                prompt = options["prompt_template"].replace("{prompt}", text_field(row, options["prompt_field"], number))
                target = text_field(row, options["target_field"], number)
                ids = torch.tensor([encode(prompt)[-(context - generated):]], device=device)
                if not ids.numel():
                    raise ValueError(f"No encodable prompt on row {number}")
                output_ids = model.generate(ids, attention_mask=torch.ones_like(ids), max_new_tokens=generated,
                                            do_sample=False, pad_token_id=tokenizer.eos_token_id)
                decoded = tokenizer.decode(output_ids[0, ids.shape[1]:], skip_special_tokens=True).strip()
                predictions.append(decoded)
                references.append(target.strip())
            return generated_metrics(options, predictions, references, rows, source)

    summary = {"metric": metric, "split": split, "dataset": dataset.relative_to(root).as_posix(),
               "config": options, "dataset_version_id": inputs["dataset"]["id"], "available_samples": available,
               "sample_only": sample_only,
               "source": {k: origin[k] for k in ("provider", "repo_id", "example_id", "subset", "sample",
                                                 "resolved_revision", "license", "truncated") if k in origin},
               "primary_metric": "accuracy" if benchmark else {"python": "score", "weighted": "score", "rouge": "rougeL",
                                  "masked_lm": "masked_accuracy"}.get(metric, metric),
               "higher_is_better": options.get("higher_is_better", metric != "perplexity"),
               "model_version_id": model_id, "metrics": score(model_path)}
    if "baseline" in inputs:
        baseline_path, _, baseline_id = select_model(root, inputs["baseline"])
        summary["baseline"] = {"model_version_id": baseline_id, "metrics": score(baseline_path)}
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
