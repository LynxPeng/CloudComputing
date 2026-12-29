"""BERT encoder objective, shared by preparation, training and offline evaluation."""
import random

from traincloud.training_samples import text_field


def objective(config):
    if config.get("model_type") == "bert" and not config.get("is_decoder", False):
        return "masked_lm"
    return "causal_lm"


def check_objective(actual, stage, options):
    if actual is None:
        return
    if stage in {"pretrain", "continue-pretrain"}:
        expected = options.get("objective", "auto")
        if "mlm_probability" in options:
            expected = "masked_lm"
    elif stage == "evaluate" and options.get("metric") == "masked_lm":
        expected = "masked_lm"
    else:
        expected = "causal_lm"
    if expected not in {"auto", actual}:
        raise ValueError(f"{stage} requires {expected}, selected model uses {actual}")


def check_tokenizer(tokenizer):
    ids = [tokenizer.mask_token_id, tokenizer.cls_token_id, tokenizer.sep_token_id, tokenizer.pad_token_id]
    if None in ids or len(set(ids)) != 4 or len(tokenizer) <= len(tokenizer.all_special_ids):
        raise ValueError("masked_lm requires distinct MASK, CLS, SEP and PAD tokens and a nonempty vocabulary")


def encoder_samples(rows, encode, tokenizer, context, field):
    check_tokenizer(tokenizer)
    special = set(tokenizer.all_special_ids)
    samples = []
    for n, row in enumerate(rows, 1):
        tokens = encode(text_field(row, field, n))
        for start in range(0, len(tokens), context - 2):
            segment = tokens[start:start + context - 2]
            if any(t not in special for t in segment):
                samples.append({"input_ids": [tokenizer.cls_token_id, *segment, tokenizer.sep_token_id]})
    return samples


class MaskedSamples:
    """Mask on access. A local per-example RNG is independent of worker prefetch and resume skips."""
    def __init__(self, items, tokenizer, probability, seed, *, training):
        check_tokenizer(tokenizer)
        self.items = items
        self.special = set(tokenizer.all_special_ids)
        self.vocab = tuple(i for i in range(len(tokenizer)) if i not in self.special)
        self.mask = tokenizer.mask_token_id
        self.probability, self.seed, self.training = probability, seed, training
        self.epoch = 0

    def set_epoch(self, epoch):
        if self.training:
            self.epoch = epoch

    def __len__(self):
        return len(self.items)

    def __getitem__(self, index):
        tokens = self.items[index]["input_ids"].copy()
        positions = [i for i, token in enumerate(tokens) if token not in self.special]
        if not positions:
            raise ValueError("No tokens available for masked_lm")
        labels = [-100] * len(tokens)
        rng = random.Random(f"{self.seed}:{self.epoch}:{index}")
        for pos in rng.sample(positions, max(1, round(len(positions) * self.probability))):
            labels[pos] = tokens[pos]
            draw = rng.random()
            if draw < .8:
                tokens[pos] = self.mask
            elif draw < .9:
                tokens[pos] = rng.choice(self.vocab)
        return {"input_ids": tokens, "labels": labels}


def score_masked(model, tokenizer, rows, encode, context, options, device):
    import torch
    import math

    length = options.get("sequence_length", min(128, context))
    if not 3 <= length <= context:
        raise ValueError(f"masked_lm sequence_length must be between 3 and {context}")
    items = encoder_samples(rows, encode, tokenizer, length, options["text_field"])
    examples = MaskedSamples(items, tokenizer, options["mlm_probability"], options["seed"], training=False)
    correct = scored = 0
    loss = 0.
    for item in examples:
        batch = {key: torch.tensor([values], device=device) for key, values in item.items()}
        result = model(**batch)
        labels = batch["labels"]
        count = (labels != -100).sum().item()
        loss += result.loss.item() * count
        scored += count
        correct += (result.logits.argmax(-1) == labels).sum().item()
    if not scored or not math.isfinite(loss):
        raise ValueError("No finite masked_lm likelihood could be calculated")
    return {"masked_loss": loss / scored, "masked_accuracy": correct / scored,
            "masked_tokens": scored, "correct_tokens": correct, "samples": len(rows)}
