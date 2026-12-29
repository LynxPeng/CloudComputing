"""Strict public training configuration and explicit Trainer argument mapping."""
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator


class CommonTraining(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, allow_inf_nan=False)
    steps: int = Field(20, ge=1, le=200000)
    batch_size: int = Field(1, ge=1, le=32)
    gradient_accumulation: int = Field(1, ge=1, le=128)
    learning_rate: float = Field(3e-4, gt=0, le=1)
    optim: Literal['adamw_torch', 'adamw_torch_fused'] = 'adamw_torch'
    weight_decay: float = Field(0., ge=0, le=1)
    adam_beta1: float = Field(.9, ge=0, lt=1)
    adam_beta2: float = Field(.999, ge=0, lt=1)
    adam_epsilon: float = Field(1e-8, gt=0, le=1)
    lr_scheduler_type: Literal['linear', 'cosine', 'constant', 'constant_with_warmup'] = 'linear'
    warmup_steps: int = Field(0, ge=0)
    warmup_ratio: float = Field(0., ge=0, lt=1)
    max_grad_norm: float = Field(1., gt=0)
    bf16: bool = False
    fp16: bool = False
    gradient_checkpointing: bool = False
    seed: int = Field(42, ge=0, le=2**31-1)
    save_steps: int | None = Field(None, ge=1)
    save_total_limit: int = Field(2, ge=1, le=100)
    logging_steps: int = Field(1, ge=1)
    dataloader_num_workers: int = Field(0, ge=0, le=8)
    dataloader_pin_memory: bool = True

    @model_validator(mode='after')
    def combinations(self):
        if self.bf16 and self.fp16:
            raise ValueError('bf16 and fp16 are mutually exclusive')
        if self.warmup_steps and self.warmup_ratio:
            raise ValueError('Choose warmup_steps or warmup_ratio, not both')
        if self.warmup_steps > self.steps:
            raise ValueError('warmup_steps must not exceed steps')
        if self.lr_scheduler_type == 'constant' and (self.warmup_steps or self.warmup_ratio):
            raise ValueError('constant scheduler ignores warmup; use constant_with_warmup')
        if self.logging_steps > self.steps or (self.save_steps and self.save_steps > self.steps):
            raise ValueError('logging_steps and save_steps must not exceed steps')
        return self


class Supervised(CommonTraining):
    workers: int = Field(1, ge=1, le=2, description="每节点一个进程，2 表示双机 CPU DDP")
    dataset_storage: Literal["shared", "hdfs"] = "shared"
    data_seed: int | None = Field(None, ge=0, le=2**31-1)
    sequence_length: int = Field(128, ge=8, le=4096)
    eval_strategy: Literal['steps', 'no'] = 'steps'
    eval_steps: int | None = Field(None, ge=1)
    eval_batch_size: int = Field(1, ge=1, le=32)

    @model_validator(mode='after')
    def evaluation(self):
        if self.eval_strategy == 'no' and (self.eval_steps is not None or 'eval_batch_size' in self.model_fields_set):
            raise ValueError('eval_steps/eval_batch_size requires eval_strategy=steps')
        if self.eval_steps is not None and self.eval_steps > self.steps:
            raise ValueError('eval_steps must not exceed steps')
        return self


class LanguageTraining(Supervised):
    text_field: str = Field('text', min_length=1, max_length=128)
    objective: Literal['auto', 'causal_lm', 'masked_lm'] = 'auto'
    mlm_probability: float = Field(.15, gt=0, le=1)

    @model_validator(mode='after')
    def masking(self):
        if self.objective == 'causal_lm' and 'mlm_probability' in self.model_fields_set:
            raise ValueError('mlm_probability requires masked_lm')
        return self


class Adaptable(Supervised):
    training_method: Literal['full', 'lora', 'qlora'] = 'full'
    lora_rank: int = Field(8, ge=1, le=256)
    lora_alpha: float = Field(16., gt=0, le=4096)
    lora_dropout: float = Field(0., ge=0, lt=1)
    lora_targets: list[str] = Field(default_factory=list, min_length=1, max_length=64)

    @model_validator(mode='after')
    def adapters(self):
        if self.training_method == 'full' and any(k.startswith('lora_') for k in self.model_fields_set):
            raise ValueError('LoRA options require training_method=lora or qlora')
        if any(not key.isidentifier() or len(key) > 128 for key in self.lora_targets):
            raise ValueError('Specify projection names such as q_proj or c_attn')
        return self


class ContinuedTraining(Adaptable, LanguageTraining):
    pass


class InstructionTraining(Adaptable):
    prompt_template: str = Field('{prompt}\n', min_length=1, max_length=32768)
    chat_template: str | None = Field(None, min_length=1, max_length=32768)

    @model_validator(mode='after')
    def templates(self):
        if 'prompt_template' in self.model_fields_set and 'chat_template' in self.model_fields_set:
            raise ValueError('Choose prompt_template or chat_template')
        return self


class GRPOTraining(CommonTraining):
    steps: int = Field(10, ge=1, le=200000)
    batch_size: int = Field(2, ge=1, le=32)
    learning_rate: float = Field(1e-5, gt=0, le=1)
    num_generations: int = Field(2, ge=2, le=16)
    max_prompt_length: int = Field(256, ge=1, le=4096)
    max_completion_length: int = Field(32, ge=1, le=4096)
    prompt_field: str = Field('prompt', min_length=1, max_length=128)
    chat_template: str | None = Field(None, min_length=1, max_length=32768)
    beta: float = Field(0., ge=0)
    temperature: float = Field(1., gt=0)
    top_p: float = Field(1., gt=0, le=1)
    top_k: int = Field(50, ge=0)
    repetition_penalty: float = Field(1., gt=0)
    num_iterations: int = Field(1, ge=1, le=32)
    epsilon: float = Field(.2, gt=0, lt=1)
    epsilon_high: float | None = Field(None, gt=0, lt=1)
    scale_rewards: Literal['group', 'batch', 'none'] = 'group'
    loss_type: Literal['grpo', 'bnpo', 'dr_grpo', 'dapo'] = 'grpo'
    rewards: list[dict] = Field(default_factory=list, max_length=8)

    @model_validator(mode='after')
    def generation_batch(self):
        if self.batch_size * self.gradient_accumulation % self.num_generations:
            raise ValueError('batch_size * gradient_accumulation must be divisible by num_generations')
        if 'rewards' in self.model_fields_set:
            if not self.rewards:
                raise ValueError('Specify one to eight reward functions')
            for reward in self.rewards:
                allowed = {'type', 'weight'}
                kind = reward.get('type')
                if kind == 'exact_match':
                    allowed.add('target_field')
                elif kind == 'python':
                    allowed.update({'plugin_id', 'function', 'parameters'})
                elif kind != 'unique_characters':
                    raise ValueError(f'Unknown reward type: {kind}')
                if set(reward) - allowed:
                    raise ValueError(f'Unsupported {kind} reward parameters: {sorted(set(reward)-allowed)}')
        return self


SCHEMAS = {'pretrain': LanguageTraining, 'continue-pretrain': ContinuedTraining,
           'sft': InstructionTraining, 'grpo': GRPOTraining}


def validate_training(stage, config):
    if stage not in SCHEMAS and {"workers", "dataset_storage"} & config.keys():
        raise ValueError("This stage does not support distributed training or HDFS")
    if stage in SCHEMAS:
        SCHEMAS[stage].model_validate(config)
    return config


def trainer_options(stage, config, *, has_validation=False):
    parsed = SCHEMAS[stage].model_validate(config)
    values = parsed.model_dump()
    names = ['learning_rate','optim','weight_decay','adam_beta1','adam_beta2','adam_epsilon',
             'lr_scheduler_type','warmup_steps','warmup_ratio','max_grad_norm','bf16','fp16',
             'gradient_checkpointing','seed','save_total_limit','logging_steps',
             'dataloader_num_workers','dataloader_pin_memory']
    result = {key: values[key] for key in names}
    result.update(max_steps=parsed.steps, per_device_train_batch_size=parsed.batch_size,
                  gradient_accumulation_steps=parsed.gradient_accumulation,
                  save_strategy='steps', save_steps=parsed.save_steps or min(parsed.steps, 5 if stage=='grpo' else 10),
                  logging_strategy='steps', logging_nan_inf_filter=False,
                  disable_tqdm=True, report_to=[], save_safetensors=True)
    if stage != 'grpo':
        if isinstance(parsed, Adaptable) and parsed.training_method != 'full' and parsed.gradient_checkpointing:
            # Frozen input embeddings have no gradients. Reentrant checkpointing would drop the LoRA graph.
            result['gradient_checkpointing_kwargs'] = {'use_reentrant': False}
        result['data_seed'] = parsed.data_seed
        if not has_validation and (config.get('eval_strategy') == 'steps' or 'eval_steps' in config or 'eval_batch_size' in config):
            raise ValueError('Explicit evaluation configuration requires a nonempty validation split')
        result.update(eval_strategy=parsed.eval_strategy if has_validation else 'no',
                      eval_steps=parsed.eval_steps or result['save_steps'],
                      per_device_eval_batch_size=parsed.eval_batch_size,
                      skip_memory_metrics=False, include_tokens_per_second=True,
                      include_num_input_tokens_seen=True)
    else:
        for key in ('num_generations','beta','temperature','top_p','top_k','repetition_penalty',
                    'num_iterations','epsilon','epsilon_high','scale_rewards','loss_type'):
            result[key] = values[key]
    return result
