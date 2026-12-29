"""Single-reference generation metrics. Ratios are stored on a 0–1 scale."""
from collections import Counter
import math
import re


def tokenize(text, mode, lowercase):
    if lowercase:
        text = text.casefold()
    if mode == "char":
        return [char for char in text if not char.isspace()]
    if mode == "whitespace":
        return text.split()
    return re.findall(r"[\u3400-\u9fff]|[^\W_\u3400-\u9fff]+|[^\w\s]|_", text)


def overlap(left, right):
    return sum((Counter(left) & Counter(right)).values())


def ngrams(tokens, size):
    return zip(*(tokens[i:] for i in range(size)))


def lcs(left, right):
    # A set bit marks where the LCS length increases in the current DP row.
    positions = {}
    for i, word in enumerate(left):
        positions[word] = positions.get(word, 0) | (1 << i)
    state = 0
    for word in right:
        candidates = state | positions.get(word, 0)
        state = candidates & ~(candidates - ((state << 1) | 1))
    return state.bit_count()


def f_score(hits, total):
    return 2 * hits / total if total else 0.


def label_f1(pairs, average):
    predicted = Counter(a for a, _ in pairs)
    expected = Counter(b for _, b in pairs)
    correct = Counter(a for a, b in pairs if a == b)
    if average == "micro":
        return sum(correct.values()) / len(pairs)
    labels = predicted.keys() | expected.keys()
    values = {k: f_score(correct[k], predicted[k] + expected[k]) for k in labels}
    if average == "weighted":
        return sum(values[k] * expected[k] for k in labels) / len(pairs)
    return sum(values.values()) / len(labels)


def bleu(pairs, order):
    # Corpus-level clipped precision with effective order for short outputs, no smoothing.
    size = sum(len(a) for a, _ in pairs)
    if not size:
        return 0.
    brevity = min(0., 1. - sum(len(b) for _, b in pairs) / size)
    logs = []
    for n in range(1, order + 1):
        count = sum(max(0, len(a) - n + 1) for a, _ in pairs)
        if not count:
            break
        hits = sum(overlap(ngrams(a, n), ngrams(b, n)) for a, b in pairs)
        if not hits:
            return 0.
        logs.append(math.log(hits / count))
    return math.exp(brevity + sum(logs) / len(logs))


def score_text(options, predictions, references):
    metric = options["metric"]
    pairs = list(zip(predictions, references, strict=True))
    average = options.get("f1_average", "token")
    if metric == "f1" and average != "token":
        return {"f1": label_f1(pairs, average)}
    weights = options.get("weights", {})
    requested = weights.keys() if metric == "weighted" else {metric}
    mode, lower = options.get("tokenization", "auto"), options.get("lowercase", False)
    tokens = [(tokenize(a, mode, lower), tokenize(b, mode, lower)) for a, b in pairs]
    count = len(pairs)
    result = {}
    if "exact_match" in requested:
        result["exact_match"] = sum(a == b for a, b in pairs) / count
    if "f1" in requested or "rouge" in requested:
        unigram = sum(f_score(overlap(a, b), len(a) + len(b)) for a, b in tokens) / count
        if "f1" in requested:
            result["f1"] = unigram
        if "rouge" in requested:
            result["rouge1"] = unigram
            result["rouge2"] = sum(f_score(overlap(ngrams(a, 2), ngrams(b, 2)),
                                          max(0, len(a)-1) + max(0, len(b)-1)) for a, b in tokens) / count
    if "rouge" in requested or "rougeL" in requested:
        result["rougeL"] = sum(f_score(lcs(a, b), len(a) + len(b)) for a, b in tokens) / count
    if "bleu" in requested:
        result["bleu"] = bleu(tokens, options.get("bleu_order", 4))
    if metric == "weighted":
        result["score"] = sum(result[k] * w for k, w in weights.items()) / sum(weights.values())
    return result
