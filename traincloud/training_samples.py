"""Token and label construction shared by training and offline evaluation."""

import json


# Single-sequence causal training uses no segment IDs. In GPT-2 even a zero
# token_type_id adds a word embedding, changing the policy used for generation.
CAUSAL_MODEL_INPUTS = ["input_ids", "attention_mask"]


def load_causal_tokenizer(path):
    from transformers import AutoTokenizer

    # Pass at construction so both old checkpoints and newly saved tokenizers
    # use the same inputs for sampling, scoring and downstream inference.
    return AutoTokenizer.from_pretrained(path, local_files_only=True, trust_remote_code=False,
                                         model_input_names=CAUSAL_MODEL_INPUTS)


def load_rows(path):
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            if line.strip():
                yield json.loads(line)


def causal_samples(rows, encode, eos, context, field):
    tokens = []
    samples = []
    for row_number, row in enumerate(rows, 1):
        tokens.extend(encode(text_field(row, field, row_number)))
        tokens.append(eos)
        for start in range(0, len(tokens) - context + 1, context):
            sequence = tokens[start:start + context]
            samples.append({"input_ids": sequence, "labels": sequence})
        tokens = tokens[(len(tokens) // context) * context:]
    if len(tokens) >= 2:
        samples.append({"input_ids": tokens, "labels": tokens})
    return samples


def instruction_samples(rows, encode, eos, context, template, render_messages=None):
    if template.count("{prompt}") != 1:
        raise ValueError("prompt_template must contain exactly one {prompt}")
    samples = []
    for row_number, row in enumerate(rows, 1):
        if "messages" in row:
            if render_messages is None:
                raise ValueError("messages datasets require a chat template")
            prompt, completion = render_messages(row["messages"], row_number)
        else:
            prompt = template.replace("{prompt}", text_field(row, "prompt", row_number))
            completion = text_field(row, "completion", row_number)
        answer = encode(completion) + [eos]
        if len(answer) >= context:
            raise ValueError(f"Row {row_number} completion leaves no room for a prompt token")
        prefix = encode(prompt)[-(context - len(answer)):]
        if not prefix:
            raise ValueError(f"Row {row_number} has no prompt tokens")
        samples.append({"input_ids": prefix + answer, "labels": [-100] * len(prefix) + answer})
    return samples


def text_field(row, field, row_number):
    value = row.get(field)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"Row {row_number} must contain nonempty text in {field!r}")
    return value
