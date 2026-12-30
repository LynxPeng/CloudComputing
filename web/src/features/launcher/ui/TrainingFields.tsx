import { ChoiceField, RangeField, ToggleField } from '@/shared/ui/ParameterFields';
import { SelectField } from '@/shared/ui/SelectField';
import { FIELD_LABELS, methodLabels } from '@/shared/domain/fieldLabels';
import { useTrainingConfigSchema } from '../api/launcherApi';

type Config = Record<string, unknown>;

const choices: Record<string, Record<string, string>> = {
  training_method: methodLabels,
  objective: { auto: '自动', causal_lm: '因果建模', masked_lm: '掩码 MLM' },
  dataset_storage: { shared: '共享卷', hdfs: 'HDFS' },
  eval_strategy: { auto: '自动', steps: '按步验证', no: '关闭' },
  scale_rewards: { group: '组内', batch: '批内', none: '不缩放' },
  optim: { adamw_torch: 'AdamW', adamw_torch_fused: '融合 AdamW' },
};
const integerRanges = new Set([
  'batch_size', 'gradient_accumulation', 'sequence_length', 'lora_rank', 'dataloader_num_workers',
  'num_generations', 'num_iterations', 'max_prompt_length', 'max_completion_length', 'eval_batch_size',
]);
const fractions = new Set(['mlm_probability', 'top_p', 'warmup_ratio', 'weight_decay', 'lora_dropout', 'epsilon']);

const groups = [
  [
    '训练参数',
    'training_method',
    'objective',
    'mlm_probability',
    'workers',
    'dataset_storage',
    'steps',
    'batch_size',
    'gradient_accumulation',
    'learning_rate',
    'sequence_length',
    'save_steps',
    'logging_steps',
  ],
  ['低秩适配器', 'lora_rank', 'lora_alpha', 'lora_dropout', 'lora_targets'],
  [
    '数据与模板',
    'text_field',
    'prompt_field',
    'prompt_template',
    'chat_template',
    'seed',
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
  const { data: contract, error: errObj } = useTrainingConfigSchema(stage);
  const error = errObj ? (errObj instanceof Error ? errObj.message : String(errObj)) : '';

  if (!contract) {
    return (
      <p role="status" aria-busy={!error}>
        {error || '正在读取训练参数…'}
      </p>
    );
  }

  const { schema, limits } = contract;

  function update(key: string, value: unknown) {
    const next = { ...config };
    if (key === 'eval_strategy' && value === 'no') {
      delete next.eval_steps;
      delete next.eval_batch_size;
    }
    if (key === 'objective' && value !== 'masked_lm') delete next.mlm_probability;
    if (key === 'training_method' && (!value || value === 'full')) {
      for (const k of Object.keys(next)) if (k.startsWith('lora_')) delete next[k];
    }
    if (value === undefined) delete next[key];
    else next[key] = value;
    change(next);
  }

  function field(key: string) {
    const prop = schema.properties[key];
    const spec = prop.anyOf?.find((x) => x.type !== 'null') ?? prop;
    const value = String(config[key] ?? '');
    const options = spec.enum;
    const fallback = key === 'save_steps' ? '自动（不超过总步数）' : String(prop.default ?? '自动');
    const cap =
      key === 'batch_size'
        ? limits.MAX_TRAIN_BATCH_SIZE
        : ['sequence_length', 'max_prompt_length', 'max_completion_length'].includes(key)
          ? limits.MAX_SEQUENCE_LENGTH
          : ['save_steps', 'eval_steps', 'logging_steps', 'warmup_steps'].includes(key)
            ? Number(config.steps ?? schema.properties.steps.default)
            : undefined;
    const max = cap ? Math.min(spec.maximum ?? Infinity, cap) : spec.maximum;
    const label = FIELD_LABELS[key] ?? key;

    if (key === 'workers') return <ChoiceField key={key} label="训练节点数"
      options={{1: '单机', 2: '双机 DDP'}} value={value || '1'} onChange={n => update(key, Number(n))} />;
    if (key === 'bf16' && schema.properties.fp16) {
      return <ChoiceField key={key} label="混合精度" options={{off:'关闭', bf16:'BF16', fp16:'FP16'}}
        value={config.bf16 ? 'bf16' : config.fp16 ? 'fp16' : 'off'}
        onChange={v => change({...config, bf16:v === 'bf16', fp16:v === 'fp16'})} />;
    }
    if (key === 'fp16' && schema.properties.bf16) return null;
    if (spec.type === 'boolean') return <ToggleField key={key} label={label}
      checked={Boolean(config[key] ?? prop.default)} onChange={checked => update(key, checked)} />;
    if (options && choices[key]) {
      const automatic = key === 'eval_strategy';
      const items = automatic ? ['auto', ...options] : options;
      return <ChoiceField key={key} label={label}
        options={Object.fromEntries(items.map(id => [id, choices[key][id] ?? id]))}
        value={value || (automatic ? 'auto' : String(prop.default ?? items[0]))}
        onChange={v => update(key, automatic && v === 'auto' ? undefined : v)} />;
    }
    const fraction = fractions.has(key);
    const upper = max ?? spec.exclusiveMaximum;
    if ((integerRanges.has(key) || fraction) && upper != null) {
      const min = spec.minimum ?? spec.exclusiveMinimum ?? 0;
      const error = value && spec.exclusiveMinimum != null && Number(value) <= spec.exclusiveMinimum
        ? '须大于 ' + spec.exclusiveMinimum
        : value && spec.exclusiveMaximum != null && Number(value) >= spec.exclusiveMaximum
          ? '须小于 ' + spec.exclusiveMaximum : undefined;
      return <RangeField key={key} label={label} value={value} min={min} max={upper}
        error={error}
        fallback={typeof prop.default === 'number' ? prop.default : undefined}
        dragMin={spec.exclusiveMinimum != null ? min + 0.01 : min}
        dragMax={spec.exclusiveMaximum != null ? upper - 0.01 : upper}
        step={fraction ? undefined : 1} dragStep={fraction ? 0.01 : 1} percent={fraction}
        onChange={v => update(key, v === '' ? undefined : Number(v))} />;
    }

    return (
      <label className="form-field" key={key} title={key}>
        <span>{label}</span>
        {options ? (
          <SelectField value={value} onChange={nextVal => update(key, nextVal || undefined)}>
            <option value="">默认 · {fallback}</option>
            {options.map(v => <option key={v} value={v}>{v}</option>)}
          </SelectField>
        ) : key === 'lora_targets' ? (
          <input value={value} placeholder="全部投影层，或填写 q_proj,v_proj"
            onChange={e => update(key, e.target.value ? e.target.value.split(/[,，]/).map(name => name.trim()) : undefined)} />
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
  ].filter(Boolean);

  return (
    <div className="stage-form-body">
      {config.workers === 2 && (
        <p>双机 CPU 训练，每台节点按所填资源申请，按两个容器的实际运行时间计费。批大小为每个节点的批大小。</p>
      )}
      {conflicts.length > 0 && (
        <div role="alert" className="alert alert-danger">
          {conflicts.join(' · ')}
        </div>
      )}
      {groups.map(([name, ...keys], index) => {
        if (name === '低秩适配器' && !['lora', 'qlora'].includes(String(config.training_method))) return null;
        const visible = keys.filter(key => key in schema.properties &&
          (config.eval_strategy !== 'no' || !['eval_steps','eval_batch_size'].includes(key) || config[key] != null) &&
          (key !== 'mlm_probability' || config.objective === 'masked_lm' || config.mlm_probability !== undefined));
        if (!visible.length) return null;
        const fields = <div className="form-grid-3">{visible.map(field)}</div>;
        return index === 0 ? (
          <div key={name}>{fields}</div>
        ) : (
          <details key={name} className="training-fields" open={name === '生成与策略更新' || name === '低秩适配器'}>
            <summary>{name}</summary>
            {name === '低秩适配器' && <p className="muted text-xs">
              {config.training_method === 'qlora' ? '以 NF4 存储冻结的投影权重。' : '冻结原模型权重。'}
              目标层留空时适配全部投影层。GPT-2 可填 c_attn，BERT 可填 query,value。导出模型已合并适配器。
            </p>}
            {fields}
          </details>
        );
      })}
    </div>
  );
}
