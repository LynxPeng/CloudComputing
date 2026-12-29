import { describe, expect, test } from 'vitest';
import {
  cleanEmptyStrings,
  defaultStageConfig,
  estimateGptParameters,
  formatKindFromFormat,
  isImportStage,
  isTrainingStage,
  requiredSlotsFor,
} from '@/shared/domain/stages';

describe('stages domain rules', () => {
  test('classifies training and import stages accurately', () => {
    expect(isTrainingStage('pretrain')).toBe(true);
    expect(isTrainingStage('continue-pretrain')).toBe(true);
    expect(isTrainingStage('sft')).toBe(true);
    expect(isTrainingStage('grpo')).toBe(true);
    expect(isTrainingStage('evaluate')).toBe(false);
    expect(isImportStage('import-model')).toBe(true);
    expect(isImportStage('import-dataset')).toBe(true);
    expect(isImportStage('pretrain')).toBe(false);
  });

  test('provides consistent default configs and required slots per stage', () => {
    expect(defaultStageConfig('sft')).toMatchObject({ steps: 20, sequence_length: 128, learning_rate: 0.0002 });
    const grpo = defaultStageConfig('grpo');
    expect(grpo.num_generations).toBe(2);
    expect(Number(grpo.max_prompt_length) + Number(grpo.max_completion_length)).toBeLessThanOrEqual(256);
    expect(defaultStageConfig('prepare-data')).toMatchObject({ fields: { text: 'text' }, seed: 42 });
    expect(requiredSlotsFor('import-model')).toEqual([]);
    expect(requiredSlotsFor('prepare-data').map((s) => s.slot)).toEqual(['source']);
    expect(requiredSlotsFor('evaluate').map((s) => [s.slot, s.required])).toEqual([
      ['dataset', true],
      ['model', true],
      ['baseline', false],
    ]);
  });

  test('cleans empty strings recursively and estimates GPT parameter count', () => {
    expect(cleanEmptyStrings({ a: '', b: 1, nested: { x: '', y: 'ok' }, emptyNested: { z: null } })).toEqual({
      b: 1,
      nested: { y: 'ok' },
    });
    expect(estimateGptParameters({ vocab_size: 8192, shape: { n_layer: 6, n_embd: 384, n_positions: 256 } })).toBeGreaterThan(
      10_000_000,
    );
    expect(formatKindFromFormat('prepared_dataset')).toBe('dataset');
    expect(formatKindFromFormat('report')).toBe('report');
    expect(formatKindFromFormat('checkpoint')).toBe('model');
  });
});
