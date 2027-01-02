import { asNumber, isRecord, type PipelineStage, type Stage } from '@/shared/domain/types';
import { stageMeta } from '@/shared/domain/stages';
import { benchmarkFields, usesGeneration } from '@/shared/domain/evaluation';

type Config = Record<string, unknown>;

export function objectiveError(stage: Stage, config: Config, actual: unknown, baseline = false) {
  if (actual !== 'causal_lm' && actual !== 'masked_lm') return '';
  let required: unknown;
  if (stage === 'pretrain' || stage === 'continue-pretrain') {
    required = config.mlm_probability !== undefined ? 'masked_lm' : config.objective;
  } else if (stage === 'evaluate') {
    required = config.metric === 'masked_lm' ? 'masked_lm' : 'causal_lm';
  } else if (stage === 'sft' || stage === 'grpo') required = 'causal_lm';
  if (!required || required === 'auto' || actual === required) return '';
  const name = required === 'masked_lm' ? '双向 BERT 掩码模型' : '因果语言模型';
  return `「${stageMeta(stage).label}」的${baseline ? '基线' : '输入'}模型需要使用${name}，请重新选择模型或调整任务配置。`;
}

export function validatePromptTemplate(stage: Stage, config: Config) {
  if (stage !== 'sft' && !(stage === 'evaluate' && usesGeneration(config.metric))) return;
  const template = config.prompt_template;
  if (template !== undefined && (typeof template !== 'string' || template.split('{prompt}').length !== 2)) {
    throw new Error(`「${stageMeta(stage).label}」提示模板须包含且仅包含一个 {prompt}。`);
  }
}

export function invalidSplit(stage: Stage, config: Config) {
  if (stage !== 'prepare-data') return false;
  const { validation_fraction: validation = 0.1, test_fraction: test = 0.1 } = config;
  return !(typeof validation === 'number' && typeof test === 'number' &&
    validation >= 0 && test >= 0 && validation + test < 1);
}

// An omitted length is resolved by the worker against the actual model.
// Do not assume that an imported model shares the architecture of a different branch.
export function grpoBudgetError(config: Config, limits?: Record<string, number>, context?: number) {
  const batch = (asNumber(config.batch_size) ?? 2) * (asNumber(config.gradient_accumulation) ?? 1);
  const batchLimit = limits?.MAX_TRAIN_BATCH_SIZE;
  if (batchLimit && batch > batchLimit)
    return `批大小乘以梯度累积步数为 ${batch}，超过部署上限 ${batchLimit}。`;
  if (batch % (asNumber(config.num_generations) ?? 2))
    return '批大小乘以梯度累积步数须能被每组生成数整除。';
  const max = Math.min(context ?? Infinity, limits?.MAX_SEQUENCE_LENGTH ?? Infinity);
  const completion = asNumber(config.max_completion_length) ?? (context ? Math.min(32, Math.floor(context / 2)) : 1);
  const prompt = asNumber(config.max_prompt_length) ?? (context ? Math.min(256, context - completion) : 1);
  if (completion >= max || prompt + completion > max)
    return `提示词长度与生成长度合计不能超过 ${max} 个 Token，请调整 GRPO 生成参数。`;
  if (!Array.isArray(config.rewards) || !config.rewards.length || config.rewards.length > 8)
    return '请配置 1 至 8 个奖励函数。';
  let nonzero = false;
  for (const reward of config.rewards) {
    if (!isRecord(reward)) return '请检查奖励配置。';
    const { weight = 1, target_field: target = 'target' } = reward;
    if (!Number.isFinite(weight)) return '奖励权重须为有限数值。';
    if (weight !== 0) nonzero = true;
    if (reward.type === 'exact_match' && (typeof target !== 'string' || !target.trim()))
      return '请填写精确匹配的目标字段。';
    if (reward.type === 'python' && (typeof reward.plugin_id !== 'string' || !reward.plugin_id.trim()))
      return '请填写奖励插件 ID。';
  }
  if (!nonzero) return '至少一个奖励权重须非零。';
  return '';
}

// Check only a dataset produced by this draft. Existing versions may have their own schema.
export function missingMappedFields(stage: PipelineStage, config: Config, mapping: unknown) {
  const fields = isRecord(mapping) ? mapping : {text: 'text'};
  const required = new Set<string>();
  switch (stage) {
    case 'prepare-model':
    case 'pretrain':
    case 'continue-pretrain':
      required.add(String(config.text_field ?? 'text'));
      break;
    case 'sft':
      if (!Object.hasOwn(fields, 'messages')) {
        required.add('prompt');
        required.add('completion');
      }
      break;
    case 'grpo':
      required.add(String(config.prompt_field ?? 'prompt'));
      if (Array.isArray(config.rewards)) {
        for (const reward of config.rewards) {
          if (isRecord(reward) && reward.type === 'exact_match') required.add(String(reward.target_field ?? 'target'));
        }
      }
      break;
    case 'evaluate': {
      const benchmark = benchmarkFields(config.metric);
      if (benchmark) {
        for (const name of benchmark) required.add(name);
      } else if (usesGeneration(config.metric)) {
        required.add(String(config.prompt_field ?? 'prompt'));
        required.add(String(config.target_field ?? 'completion'));
      } else required.add(String(config.text_field ?? 'text'));
    }
  }
  return [...required].filter((name) => !Object.hasOwn(fields, name) || !fields[name]);
}
