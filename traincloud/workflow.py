"""Stage validation shared by workflows and individual tasks."""

import json
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from traincloud.jobs import ContainerResources


Stage = Literal["prepare-data", "prepare-model", "pretrain", "continue-pretrain", "sft", "grpo", "evaluate", "import-model", "import-dataset"]
STAGE_ORDER = {stage: position for position, stage in enumerate(Stage.__args__)}


class StageRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    stage: Stage
    resources: ContainerResources | None = Field(None, description="自定义容器资源，三项均为正整数，不能与旧规格 ID 同时指定")
    container_profile: str = Field(default="standard", min_length=1, max_length=64,
                                   description="从 /api/container-profiles 选择该阶段可用的容器规格 ID")
    config: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode='after')
    def training_parameters(self):
        from traincloud.training_config import validate_training
        if self.resources is not None and "container_profile" in self.model_fields_set:
            raise ValueError("Specify either resources or container_profile")
        validate_training(self.stage, self.config)
        if self.stage.startswith('import-'):
            from traincloud.huggingface_import import ModelImport, DatasetImport
            (ModelImport if self.stage=='import-model' else DatasetImport).model_validate(self.config)
        return self

    @field_validator("config")
    @classmethod
    def validate_config(cls, config):
        if {"container_profile", "resources"} & config.keys():
            raise ValueError("Specify resources or container_profile alongside config")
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
