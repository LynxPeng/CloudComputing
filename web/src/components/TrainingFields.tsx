import React, { useEffect, useState } from 'react';
import { api } from '../api';
import { FIELD_LABELS } from './ConfigView';

type Config = Record<string, unknown>;
type Field = {
  type?: string;
  enum?: string[];
  anyOf?: Field[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
};
type Contract = { schema: { properties: Record<string, Field> }; limits: Record<string, number> };

const groups = [
  [
    '训练参数',
    'steps',
    'batch_size',
    'gradient_accumulation',
    'learning_rate',
    'sequence_length',
    'save_steps',
    'logging_steps',
    'seed',
  ],
  [
    '数据与模板',
    'text_field',
    'prompt_field',
    'prompt_template',
    'chat_template',
    'data_seed',
    'dataloader_num_workers',
    'dataloader_pin_memory',
  ],
  [
    '生成与策略更新',
    'num_generations',
    'max_prompt_length',
    'max_completion_length',
    'beta',
    'temperature',
    'top_p',
    'top_k',
    'repetition_penalty',
    'num_iterations',
    'epsilon',
    'epsilon_high',
    'scale_rewards',
    'loss_type',
  ],
  [
    '优化器与学习率',
    'optim',
    'weight_decay',
    'adam_beta1',
    'adam_beta2',
    'adam_epsilon',
    'lr_scheduler_type',
    'warmup_steps',
    'warmup_ratio',
    'max_grad_norm',
  ],
  [
    '精度、验证与保存',
    'bf16',
    'fp16',
    'gradient_checkpointing',
    'eval_strategy',
    'eval_steps',
    'eval_batch_size',
    'save_total_limit',
  ],
];

export function TrainingFields({
  stage,
  config,
  change,
}: {
  stage: string;
  config: Config;
  change: (next: Config) => void;
}) {
  const [contract, setContract] = useState<Contract>();
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    setContract(undefined);
    setError('');
    api<Contract>('/training/config-schema/' + stage)
      .then((value) => {
        if (current) setContract(value);
      })
      .catch((e) => {
        if (current) setError(e.message);
      });
    return () => {
      current = false;
    };
  }, [stage]);
  if (!contract) return <p role="status">{error || '正在读取训练参数…'}</p>;
  const { schema, limits } = contract;
  function update(key: string, value: unknown) {
    const next = { ...config };
    if (value === undefined) delete next[key];
    else next[key] = value;
    change(next);
  }
  function field(key: string) {
    const prop = schema.properties[key];
    const spec = prop.anyOf?.find((x) => x.type !== 'null') ?? prop;
    const value = String(config[key] ?? '');
    const options = spec.type === 'boolean' ? ['true', 'false'] : spec.enum;
    const fallback =
      key === 'eval_strategy'
        ? '有验证集时按步验证'
        : key === 'save_steps'
          ? '自动（不超过总步数）'
          : prop.default == null
            ? '自动'
            : prop.default === true
              ? '开启'
              : prop.default === false
                ? '关闭'
                : String(prop.default);
    const cap =
      key === 'batch_size'
        ? limits.MAX_TRAIN_BATCH_SIZE
        : key === 'sequence_length'
          ? limits.MAX_SEQUENCE_LENGTH
          : ['save_steps', 'eval_steps', 'logging_steps', 'warmup_steps'].includes(key)
            ? Number(config.steps ?? schema.properties.steps.default)
            : undefined;
    const max = cap ? Math.min(spec.maximum ?? Infinity, cap) : spec.maximum;
    const label = FIELD_LABELS[key] ?? key;
    return (
      <label className="form-field" key={key} title={key}>
        <span>{label}</span>
        {options ? (
          <select
            value={value}
            onChange={(e) =>
              update(
                key,
                !e.target.value ? undefined : spec.type === 'boolean' ? e.target.value === 'true' : e.target.value,
              )
            }
          >
            <option value="">默认 · {fallback}</option>
            {options.map((v) => (
              <option key={v} value={v}>
                {v === 'true' ? '开启' : v === 'false' ? '关闭' : v}
              </option>
            ))}
          </select>
        ) : key.endsWith('_template') ? (
          <textarea
            rows={3}
            value={value}
            placeholder={key === 'chat_template' ? '使用模型模板' : fallback}
            onChange={(e) => update(key, e.target.value || undefined)}
          />
        ) : spec.type === 'string' ? (
          <input value={value} placeholder={fallback} onChange={(e) => update(key, e.target.value || undefined)} />
        ) : (
          <input
            type="number"
            step={spec.type === 'integer' ? 1 : 'any'}
            min={spec.minimum ?? spec.exclusiveMinimum}
            max={max}
            placeholder={fallback}
            value={value}
            onChange={(e) => update(key, e.target.value === '' ? undefined : e.target.valueAsNumber)}
          />
        )}
      </label>
    );
  }
  const conflicts = [
    config.fp16 && config.bf16 && 'FP16 和 BF16 只能启用一种',
    config.prompt_template && config.chat_template && '指令模板与对话模板只能填写一个',
    config.warmup_steps && config.warmup_ratio && '预热步数与预热比例只能设置一个非零值',
    config.eval_strategy === 'no' &&
      (config.eval_steps || config.eval_batch_size) &&
      '关闭验证时请清空验证间隔和验证批大小',
    stage === 'grpo' &&
      (Number(config.batch_size ?? 2) * Number(config.gradient_accumulation ?? 1)) %
        Number(config.num_generations ?? 2) !==
        0 &&
      '批大小乘以梯度累积步数须能被每组生成数整除',
  ].filter(Boolean);
  return (
    <div className="stage-form-body">
      {conflicts.length > 0 && (
        <div role="alert" className="alert alert-danger">
          {conflicts.join(' · ')}
        </div>
      )}
      {groups.map(([name, ...keys], index) => {
        const visible = keys.filter((key) => key in schema.properties);
        if (!visible.length) return null;
        const fields = <div className="form-grid-3">{visible.map(field)}</div>;
        return index === 0 ? (
          <div key={name}>{fields}</div>
        ) : (
          <details key={name} className="training-fields" open={name === '生成与策略更新'}>
            <summary>{name}</summary>
            {fields}
          </details>
        );
      })}
    </div>
  );
}
