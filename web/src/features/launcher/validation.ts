import { asNumber, isRecord, type PipelineStage, type Stage } from '@/shared/domain/types';
import { stageMeta } from '@/shared/domain/stages';

type Config = Record<string, unknown>;

export function validatePromptTemplate(stage: Stage, config: Config) {
  if (stage !== 'sft' && !(stage === 'evaluate' && config.metric === 'exact_match')) return;
  const template = config.prompt_template;
  if (template !== undefined && (typeof template !== 'string' || template.split('{prompt}').length !== 2)) {
    throw new Error(`「${stageMeta(stage).label}」提示模板须包含且仅包含一个 {prompt}。`);
  }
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
    case 'evaluate':
      if (config.metric === 'exact_match') {
        required.add('prompt');
        required.add(String(config.target_field ?? 'completion'));
      } else required.add(String(config.text_field ?? 'text'));
  }
  return [...required].filter((name) => !Object.hasOwn(fields, name) || !fields[name]);
}
