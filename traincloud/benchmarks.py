"""Offline, labeled MMLU, C-Eval and GSM8K evaluation on a selected dataset version."""
from collections import defaultdict
from decimal import Decimal
import math
import re

from traincloud.training_samples import load_rows, text_field


LETTERS = "ABCD"
NUMBER = re.compile(r"[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?")


def number(text, mode="strict"):
    final = text.rsplit("####", 1)[-1].strip()
    if mode == "last_number" and "####" not in text:
        candidates = NUMBER.findall(final)
        final = candidates[-1] if candidates else ""
    if len(final) <= 128 and NUMBER.fullmatch(final):
        return Decimal(final.replace(",", ""))
    return None


def question(metric, row, default_subject):
    prompt = text_field(row, "question", 1).strip()
    subject = row.get("subject", default_subject)
    if not isinstance(subject, str) or not subject.strip() or len(subject) > 128:
        raise ValueError("Invalid subject")
    answer = row.get("answer")
    if metric == "gsm8k":
        if not isinstance(answer, (str, int, float)) or number(str(answer)) is None:
            raise ValueError("Missing numeric GSM8K answer")
        return f"Question: {prompt}\nAnswer:", str(answer).strip(), subject
    choices = row.get("choices") if metric == "mmlu" else [row.get(letter) for letter in LETTERS]
    if not isinstance(choices, list) or len(choices) != 4 or not all(isinstance(c, str) and c.strip() for c in choices):
        raise ValueError("Four nonempty choices required")
    if metric == "mmlu" and (type(answer) is int or isinstance(answer, str) and answer in ("0", "1", "2", "3")):
        answer = LETTERS[int(answer)] if 0 <= int(answer) < 4 else None
    if not isinstance(answer, str) or answer.strip().upper() not in tuple(LETTERS):
        raise ValueError("Missing or invalid answer. Use a labeled split such as C-Eval val.")
    body = "\n".join(f"{letter}. {choice.strip()}" for letter, choice in zip(LETTERS, choices))
    return prompt + "\n" + body + ("\n答案：" if metric == "ceval" else "\nAnswer:"), answer.strip().upper(), subject


def benchmark_rows(dataset, rows, options, source):
    metric, count = options["metric"], options["few_shot"]
    fallback = source.get("subset") if metric == "ceval" else metric
    fallback = fallback or metric

    def parse(row, index, split):
        try:
            return question(metric, row, fallback)
        except ValueError as error:
            raise ValueError(f"{metric} {split} row {index}: {error}") from error

    demos = defaultdict(list)
    if count:
        excluded = {row.get("question", "").strip() for row in rows if isinstance(row.get("question"), str)}
        for index, row in enumerate(load_rows(dataset / "train.jsonl"), 1):
            prompt, label, subject = parse(row, index, "train")
            key = row["question"].strip()
            if key not in excluded and len(demos[subject]) < count:
                demos[subject].append(f"{prompt} {label}\n\n")
                excluded.add(key)
    for index, row in enumerate(rows, 1):
        prompt, label, subject = parse(row, index, options.get("split", "evaluation"))
        if len(demos[subject]) != count:
            raise ValueError(f"Not enough distinct training demonstrations for {subject}")
        header = ""
        if options["prompt_style"] == "standard":
            if metric == "mmlu":
                header = f"The following are multiple choice questions (with answers) about {subject.replace('_', ' ')}.\n\n"
            elif metric == "ceval":
                header = f"以下是关于{subject}的单项选择题，请直接给出正确答案的选项。\n\n"
            else:
                header = "Solve the problem. End your answer with #### followed by the final number.\n\n"
        yield header + "".join(demos[subject]) + prompt, label, subject


def predict_choice(model, ids, choices):
    # Score the entire answer suffix, even when a space and letter are separate tokens.
    import torch
    def likelihoods(prefix, targets):
        tokens = torch.cat((ids, prefix.unsqueeze(0)), dim=1)
        logits = model(input_ids=tokens).logits[0, ids.size(1) - 1:].float()
        return logits.log_softmax(-1).gather(-1, torch.stack(targets, dim=1)).sum(0)

    prefix = choices[0][:-1]
    if all(torch.equal(prefix, suffix[:-1]) for suffix in choices[1:]):
        scores = likelihoods(prefix, choices).tolist()
    else:
        scores = [likelihoods(suffix[:-1], [suffix]).item() for suffix in choices]
    if not all(map(math.isfinite, scores)):
        raise ValueError("Nonfinite choice likelihood")
    return LETTERS[scores.index(max(scores))]


def score_benchmark(model, tokenizer, encode, dataset, rows, source, options, context, device):
    import torch
    metric = options["metric"]
    groups = defaultdict(lambda: {"samples": 0, "correct": 0})
    unparsed = 0
    if metric == "gsm8k":
        reserve = options["max_new_tokens"]
    else:
        suffixes = [encode((" " if metric == "mmlu" else "") + letter) for letter in LETTERS]
        if not all(suffixes) or len(set(map(tuple, suffixes))) != 4:
            raise ValueError("Tokenizer cannot distinguish A, B, C and D")
        choices = [torch.tensor(ids, device=device) for ids in suffixes]
        reserve = max(map(len, suffixes))
    examples = benchmark_rows(dataset, rows, options, source)
    for i, (prompt, answer, subject) in enumerate(examples, 1):
        ids = torch.tensor([encode(prompt)], device=device)
        if not ids.numel() or ids.numel() + reserve > context:
            raise ValueError(f"{metric} row {i} requires {ids.numel()+reserve} tokens, context limit is {context}. "
                             "Use fewer demonstrations, compact prompts or a longer context.")
        if metric == "gsm8k":
            output = model.generate(ids, attention_mask=torch.ones_like(ids), do_sample=False, num_beams=1,
                                    max_new_tokens=reserve, pad_token_id=tokenizer.eos_token_id)
            text = tokenizer.decode(output[0, ids.size(1):], skip_special_tokens=True)
            predicted = number(text, options["answer_extraction"])
            unparsed += predicted is None
            hit = predicted is not None and predicted == number(answer)
        else:
            hit = predict_choice(model, ids, choices) == answer
        groups[subject]["samples"] += 1
        groups[subject]["correct"] += hit
        if len(groups) > 256:
            raise ValueError("Too many benchmark subjects")
    for item in groups.values():
        item["accuracy"] = item["correct"] / item["samples"]
    correct = sum(s["correct"] for s in groups.values())
    return {"accuracy": correct / len(rows), "samples": len(rows), "correct": correct,
            "macro_accuracy": sum(s["accuracy"] for s in groups.values()) / len(groups),
            "subjects": dict(groups), **({"unparsed": unparsed} if metric == "gsm8k" else {})}
