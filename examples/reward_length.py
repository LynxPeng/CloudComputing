"""A GRPO demo reward that favors completions near a configurable length."""


def reward(*, completions, parameters, **kwargs):
    target = int(parameters.get("target_characters", 24))
    return [-abs(target - len(text.strip())) for text in completions]
