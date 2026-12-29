"""Stage validation shared by workflows and individual tasks."""

import json
from typing import Any, Literal, get_args

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from traincloud.jobs import ContainerResources


Stage = Literal["prepare-data", "prepare-model", "pretrain", "continue-pretrain", "sft", "grpo", "evaluate", "import-model", "import-dataset"]
STAGES = get_args(Stage)


class StageRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    stage: Stage
    resources: ContainerResources | None = Field(None, description="容器资源（CPU 核数、内存 MiB、临时磁盘 MiB），缺省使用阶段默认值")
    config: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode='after')
    def training_parameters(self):
        from traincloud.training_config import validate_training
        validate_training(self.stage, self.config)
        if self.stage == "evaluate":
            from traincloud.evaluation_config import evaluation_options
            evaluation_options(self.config)
        if self.stage == "prepare-model":
            from traincloud.prepare_model import model_dimensions
            model_dimensions(self.config)
        if self.stage == "prepare-data":
            for key in ("shuffle", "trim", "deduplicate"):
                if key in self.config and type(self.config[key]) is not bool:
                    raise ValueError(f"{key} must be a boolean")
        if self.stage.startswith('import-'):
            from traincloud.huggingface_import import ModelImport, DatasetImport
            (ModelImport if self.stage=='import-model' else DatasetImport).model_validate(self.config)
        return self

    @field_validator("config")
    @classmethod
    def validate_config(cls, config):
        if "resources" in config:
            raise ValueError("Specify resources alongside config")
        try:
            encoded = json.dumps(config, allow_nan=False)
        except (OverflowError, ValueError) as error:
            raise ValueError("Stage config must contain finite JSON values") from error
        if len(encoded.encode("utf-8")) > 65536:
            raise ValueError("Stage config exceeds 64 KiB")
        return config


def uses_python_reward(step):
    rewards = step.config.get("rewards")
    return step.stage == "grpo" and isinstance(rewards, list) and any(
        isinstance(reward, dict) and reward.get("type") == "python" for reward in rewards
    )
