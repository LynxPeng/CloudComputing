"""Versioned reward functions evaluated within the training worker."""

import importlib.util
import json
import math
import os
from functools import wraps
from numbers import Real
from uuid import UUID


def completion_text(completion):
    if isinstance(completion, str):
        return completion
    return "\n".join(message["content"] for message in completion)


def build_rewards(root, specs):
    if not isinstance(specs, list) or not 1 <= len(specs) <= 8:
        raise ValueError("Specify one to eight reward functions")
    functions, weights = [], []
    for index, spec in enumerate(specs):
        kind = spec["type"]
        weight = float(spec.get("weight", 1))
        if not math.isfinite(weight):
            raise ValueError("Reward weights must be finite")
        if kind == "unique_characters":
            def reward(completions, **kwargs):
                return [len(set(completion_text(item))) for item in completions]
        elif kind == "exact_match":
            field = spec.get("target_field", "target")
            def reward(completions, *, value_field=field, **kwargs):
                return [completion_text(item).strip() == expected.strip()
                        for item, expected in zip(completions, kwargs[value_field], strict=True)]
        elif kind == "python":
            reward = load_plugin(root, spec)
        else:
            raise ValueError(f"Unknown reward function {kind!r}")
        functions.append(checked_reward(reward, f"{kind}_{index + 1}"))
        weights.append(weight)
    if not any(weights):
        raise ValueError("At least one reward weight must be nonzero")
    return functions, weights


def load_plugin(root, entry):
    if os.getenv("ALLOW_PYTHON_REWARDS") != "true":
        raise ValueError("This worker does not permit uploaded Python rewards")
    plugin_id = UUID(entry["plugin_id"])
    path = root / "plugins" / f"{plugin_id}.py"
    name = entry.get("function", "reward")
    if not name.isidentifier() or name.startswith("_"):
        raise ValueError("Invalid reward entry point")
    spec = importlib.util.spec_from_file_location(f"traincloud_reward_{plugin_id.hex}", path)
    if spec is None or spec.loader is None:
        raise ValueError("Reward plugin could not be loaded")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    function = getattr(module, name, None)
    if not callable(function):
        raise ValueError("Reward entry point is not callable")
    parameters = entry.get("parameters", {})
    if not isinstance(parameters, dict):
        raise ValueError("Reward parameters must be an object")

    def reward(completions, **kwargs):
        return function(completions=completions, parameters=parameters, **kwargs)

    return reward


def checked_reward(function, name):
    def calculate(completions, **kwargs):
        rewards = list(function(completions=completions, **kwargs))
        if len(rewards) != len(completions):
            raise ValueError(f"Reward {name} must return one value per completion")
        if any(not isinstance(value, Real) or not math.isfinite(value) for value in rewards):
            raise ValueError(f"Reward {name} returned a nonfinite or nonnumeric value")
        return [float(value) for value in rewards]

    calculate.__name__ = name
    return calculate


def record_rollouts(functions, path, limit=16):
    saved = 0
    batch = []
    text_limit = 2048

    def recording_reward(function, index):
        @wraps(function)
        def calculate(*, prompts, completions, trainer_state, **kwargs):
            nonlocal saved, batch
            scores = function(prompts=prompts, completions=completions, trainer_state=trainer_state, **kwargs)
            if saved >= limit:
                return scores
            if index == 0:
                batch = []
                for prompt, completion in zip(prompts[:limit - saved], completions[:limit - saved], strict=True):
                    completion = completion_text(completion)
                    batch.append({"step": trainer_state.global_step, "prompt": prompt[:text_limit],
                                  "completion": completion[:text_limit], "rewards": {},
                                  "truncated": len(prompt) > text_limit or len(completion) > text_limit})
            for record, score in zip(batch, scores):
                record["rewards"][function.__name__] = score
            if index == len(functions) - 1:
                with path.open("a", encoding="utf-8") as stream:
                    for record in batch:
                        stream.write(json.dumps(record, ensure_ascii=False, allow_nan=False) + "\n")
                saved += len(batch)
            return scores

        return calculate

    return [recording_reward(function, index) for index, function in enumerate(functions)]
