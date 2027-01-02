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
    config: dict[str, Any] = Field(default_factory=dict, description=(
        "阶段参数。prepare-data 仅接受 fields、trim、shuffle、deduplicate、seed、validation_fraction、test_fraction，"
        "两项比例非负且总和小于 1。GRPO 须配置 1 至 8 个 rewards，权重为有限数值且至少一个非零。"
        "完整恢复省略 config 和 inputs。"))

    @model_validator(mode='after')
    def training_parameters(self):
        from traincloud.training_config import validate_training
        if not getattr(self, "resume_checkpoint_id", None) or self.config:
            validate_training(self.stage, self.config)
        if self.stage == "evaluate":
            from traincloud.evaluation_config import evaluation_options
            evaluation_options(self.config)
        if self.stage == "prepare-model":
            from traincloud.prepare_model import model_dimensions
            model_dimensions(self.config)
        if self.stage == "prepare-data":
            from traincloud.prepare_data import data_options
            data_options(self.config)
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
