import { isRecord, type AssetFormat, type AssetKind, type Stage } from './types';

export const STAGES = [
  { key: 'prepare-data', label: '数据准备', short: '数据', desc: '清洗、去重与数据集划分' },
  { key: 'prepare-model', label: '分词与模型', short: '模型', desc: '训练分词器与初始化模型配置' },
  { key: 'pretrain', label: '预训练', short: '预训练', desc: '从随机权重开始因果语言建模' },
  { key: 'continue-pretrain', label: '继续预训练', short: '续训', desc: '基于已有模型进行领域增量训练' },
  { key: 'sft', label: '指令微调', short: 'SFT', desc: '指令-回答或对话模板有监督微调' },
  { key: 'grpo', label: 'GRPO 对齐', short: 'GRPO', desc: '基于组相对策略优化的强化学习' },
  { key: 'evaluate', label: '评估与交付', short: '评估', desc: '指标评测、基线对比与模型打包导出' },
] as const;

export const IMPORTS = [
  { key: 'import-model', label: '模型导入', short: '模型导入', desc: '从 Hugging Face 导入模型与分词器' },
  { key: 'import-dataset', label: '数据集导入', short: '数据集导入', desc: '从 Hugging Face 导入数据集' },
] as const;

const TRAINING_STAGES = new Set<Stage>(['pretrain', 'continue-pretrain', 'sft', 'grpo']);

export function isTrainingStage(stage: Stage): boolean {
  return TRAINING_STAGES.has(stage);
}

export function isImportStage(stage: Stage): boolean {
  return stage.startsWith('import-');
}

export function stageMeta(stage: Stage) {
  return (
    [...STAGES, ...IMPORTS].find((item) => item.key === stage) ?? { key: stage, label: stage, short: stage, desc: '' }
  );
}

export type InputSlotKey = 'source' | 'dataset' | 'model' | 'baseline';

export const STAGE_OUTPUT_KIND: Record<Stage, AssetKind> = {
  'import-model': 'model',
  'import-dataset': 'dataset',
  'prepare-data': 'dataset',
  'prepare-model': 'model',
  pretrain: 'model',
  'continue-pretrain': 'model',
  sft: 'model',
  grpo: 'model',
  evaluate: 'report',
};

export const STAGE_OUTPUT_FORMAT: Record<Stage, AssetFormat> = {
  'import-model': 'model',
  'import-dataset': 'prepared_dataset',
  'prepare-data': 'prepared_dataset',
  'prepare-model': 'model_config',
  pretrain: 'model',
  'continue-pretrain': 'model',
  sft: 'model',
  grpo: 'model',
  evaluate: 'report',
};

export function formatKindFromFormat(format: string): AssetKind {
  if (format === 'raw_dataset' || format === 'prepared_dataset') return 'dataset';
  if (format === 'report') return 'report';
  return 'model';
}

export function requiredSlotsFor(stage: Stage): Array<{ slot: InputSlotKey; required: boolean; formats: AssetFormat[] }> {
  if (isImportStage(stage)) return [];
  if (stage === 'prepare-data') {
    return [{ slot: 'source', required: true, formats: ['raw_dataset'] }];
  }
  if (stage === 'prepare-model') {
    return [{ slot: 'dataset', required: true, formats: ['prepared_dataset'] }];
  }
  if (stage === 'pretrain') {
    return [
      { slot: 'dataset', required: true, formats: ['prepared_dataset'] },
      { slot: 'model', required: true, formats: ['model_config', 'model', 'checkpoint'] },
    ];
  }
  if (stage === 'evaluate') {
    return [
      { slot: 'dataset', required: true, formats: ['prepared_dataset'] },
      { slot: 'model', required: true, formats: ['model', 'checkpoint'] },
      { slot: 'baseline', required: false, formats: ['model', 'checkpoint'] },
    ];
  }
  return [
    { slot: 'dataset', required: true, formats: ['prepared_dataset'] },
    { slot: 'model', required: true, formats: ['model', 'checkpoint'] },
  ];
}

export function defaultStageConfig(stage: Stage): Record<string, unknown> {
  switch (stage) {
    case 'import-model':
      return { repo_id: '', revision: 'main' };
    case 'import-dataset':
      return {
        repo_id: '',
        revision: 'main',
        splits: { train: 'train' },
        fields: { text: 'text' },
        max_rows_per_split: 10000,
      };
    case 'prepare-data':
      return {
        fields: { text: 'text' },
        validation_fraction: 0.1,
        test_fraction: 0.1,
        seed: 42,
      };
    case 'prepare-model':
      return {
        text_field: 'text',
        vocab_size: 8192,
        sequence_length: 128,
        architecture: 'gpt2',
        shape: { n_layer: 6, n_embd: 384, n_head: 6, n_positions: 256 },
      };
    case 'pretrain':
    case 'continue-pretrain':
      return {
        steps: 20,
        batch_size: 1,
        gradient_accumulation: 1,
        learning_rate: 0.0003,
        sequence_length: 128,
        seed: 42,
        bf16: false,
      };
    case 'sft':
      return {
        steps: 20,
        batch_size: 1,
        gradient_accumulation: 1,
        learning_rate: 0.0002,
        sequence_length: 128,
        seed: 42,
        bf16: false,
      };
    case 'grpo':
      return {
        prompt_field: 'prompt',
        steps: 10,
        num_generations: 2,
        batch_size: 2,
        gradient_accumulation: 1,
        // The default model has a 256-token window including the generated answer.
        max_prompt_length: 224,
        max_completion_length: 32,
        learning_rate: 0.00001,
        beta: 0.0,
        temperature: 1.0,
        top_p: 1.0,
        rewards: [{ type: 'unique_characters', weight: 1.0 }],
      };
    case 'evaluate':
      return {
        split: 'test',
        metric: 'perplexity',
        text_field: 'text',
        sequence_length: 128,
      };
  }
}

export function cleanEmptyStrings(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val === '' || val === undefined || val === null) continue;
    if (isRecord(val)) {
      const cleaned = cleanEmptyStrings(val);
      if (Object.keys(cleaned).length > 0) result[key] = cleaned;
    } else {
      result[key] = val;
    }
  }
  return result;
}

const positive = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback);

export function estimateGptParameters(config: Record<string, unknown>): number {
  const shape = isRecord(config.shape) ? config.shape : {};
  const width = positive(shape.n_embd, 384);
  const layers = positive(shape.n_layer, 6);
  const vocab = positive(config.vocab_size, 8192);
  const context = positive(shape.n_positions, 256);
  if (config.architecture === 'llama' || config.architecture === 'qwen2')
    return vocab * width + layers * (16 * width ** 2 + (config.architecture === 'llama' ? 2 : 5) * width) + width;
  const base = (vocab + context) * width + layers * (12 * width ** 2 + 13 * width);
  const bert = config.architecture === 'bert' || config.architecture === 'bert_mlm';
  return base + (bert ? width ** 2 + 7 * width + vocab : 2 * width);
}
