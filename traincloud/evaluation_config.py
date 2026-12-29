"""Evaluation settings shared by task admission and the offline worker."""
import ast
from hashlib import sha256
import os
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, model_validator


class Evaluation(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    metric: str = "perplexity"
    split: Literal["train", "validation", "test"] = "test"
    max_samples: int | None = Field(None, ge=1, le=1_000_000)


class LanguageModel(Evaluation):
    sequence_length: int | None = Field(None, ge=2, le=4096)
    text_field: str = Field("text", min_length=1, max_length=128)


class MaskedEvaluation(LanguageModel):
    sequence_length: int | None = Field(None, ge=3, le=4096)
    seed: int = Field(42, ge=0, le=2**31-1)
    mlm_probability: float = Field(.15, gt=0, le=1)


class Benchmark(Evaluation):
    split: Literal["validation", "test"] = "test"
    few_shot: int = Field(0, ge=0, le=5)
    prompt_style: Literal["compact", "standard"] = "compact"


class CEval(Benchmark):
    split: Literal["validation", "test"] = "validation"


class GSM8K(Benchmark):
    few_shot: int = Field(0, ge=0, le=8)
    max_new_tokens: int = Field(64, ge=1, le=4095)
    answer_extraction: Literal["strict", "last_number"] = "strict"


class Generated(Evaluation):
    prompt_template: str = Field("{prompt}\n", min_length=1, max_length=32768)
    prompt_field: str = Field("prompt", min_length=1, max_length=128)
    target_field: str = Field("completion", min_length=1, max_length=128)
    max_new_tokens: int | None = Field(None, ge=1, le=4095)

    @model_validator(mode="after")
    def template(self):
        if self.prompt_template.count("{prompt}") != 1:
            raise ValueError("prompt_template must contain exactly one {prompt}")
        return self


class Tokenized(Generated):
    tokenization: Literal["auto", "whitespace", "char"] = "auto"
    lowercase: bool = False


class F1(Tokenized):
    f1_average: Literal["token", "macro", "micro", "weighted"] = "token"

    @model_validator(mode="after")
    def classification(self):
        if self.f1_average != "token" and self.model_fields_set & {"tokenization", "lowercase"}:
            raise ValueError("Classification F1 compares complete labels without tokenization")
        return self


class Bleu(Tokenized):
    bleu_order: int = Field(4, ge=1, le=4)


class Weighted(Generated):
    weights: dict[Literal["exact_match", "f1", "bleu", "rougeL"], float] = {"exact_match": 1., "f1": 1.}

    @model_validator(mode="after")
    def check_weights(self):
        if not any(self.weights.values()) or any(not 0 <= w <= 1e6 for w in self.weights.values()):
            raise ValueError("Provide nonnegative metric weights with at least one positive value")
        return self


class PythonMetric(Generated):
    plugin_id: str
    plugin_sha256: str = Field(pattern="^[a-f0-9]{64}$")
    function: str = Field("metric", pattern="^[a-zA-Z][a-zA-Z0-9_]{0,127}$")
    parameters: dict = Field(default_factory=dict)
    higher_is_better: bool = True

    @model_validator(mode="after")
    def plugin(self):
        UUID(self.plugin_id)
        return self


def evaluation_options(config):
    schemas = {"perplexity": LanguageModel, "masked_lm": MaskedEvaluation, "exact_match": Generated, "python": PythonMetric,
               "f1": F1, "bleu": Bleu, "rouge": Tokenized, "weighted": Weighted,
               "mmlu": Benchmark, "ceval": CEval, "gsm8k": GSM8K}
    metric = config.get("metric", "perplexity")
    if not isinstance(metric, str) or metric not in schemas:
        raise ValueError(f"Unsupported evaluation metric. Choose from {', '.join(schemas)}")
    return schemas[metric].model_validate(config).model_dump(exclude_none=True)


def metric_source(root, options):
    if os.getenv("ALLOW_PYTHON_METRICS") != "true":
        raise ValueError("Python evaluation plugins are disabled")
    path = root / "metrics" / f"{UUID(options['plugin_id'])}.py"
    if not path.is_file() or path.is_symlink():
        raise ValueError("Metric plugin not found")
    data = path.read_bytes()
    if sha256(data).hexdigest() != options["plugin_sha256"]:
        raise ValueError("Metric plugin digest mismatch")
    name = options.get("function", "metric")
    if not any(isinstance(fn, ast.FunctionDef) and fn.name == name for fn in ast.parse(data).body):
        raise ValueError("Unknown metric function")
    return data
