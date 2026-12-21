import { describe, expect, it } from 'vitest';
import { registeredExample, supportsExample, type OfficialExample } from '@/shared/domain/officialExamples';
import type { Stage } from '@/shared/domain/types';

const model: OfficialExample = {
  kind: 'model',
  id: 'demo',
  name: 'Demo Model',
  revision: 'v1',
  description: '',
  metadata: {},
};

const corpus: OfficialExample = {
  kind: 'dataset',
  id: 'corpus',
  name: 'Corpus',
  revision: 'v1',
  description: '',
  metadata: { fields: ['text'] },
};

const instructions: OfficialExample = {
  kind: 'dataset',
  id: 'instructions',
  name: 'Instructions',
  revision: 'v1',
  description: '',
  metadata: { fields: ['text', 'prompt', 'completion'] },
};

describe('officialExamples', () => {
  it('official options follow the input slot, stage and metric', () => {
    expect(supportsExample(model, 'model', 'sft')).toBe(true);
    expect(supportsExample(model, 'baseline', 'evaluate')).toBe(true);
    expect(supportsExample(model, 'dataset', 'sft')).toBe(false);
    expect(supportsExample(corpus, 'source', 'prepare-data')).toBe(false);
    for (const stage of ['prepare-model', 'pretrain', 'continue-pretrain', 'evaluate'] as Stage[]) {
      expect(supportsExample(corpus, 'dataset', stage)).toBe(true);
    }
    for (const stage of ['sft', 'grpo', 'evaluate'] as Stage[]) {
      expect(supportsExample(corpus, 'dataset', stage, 'exact_match')).toBe(false);
      expect(supportsExample(instructions, 'dataset', stage, 'exact_match')).toBe(true);
    }
  });

  it('only official versions with matching content resolve to the active example', () => {
    const source = { provider: 'traincloud', example_id: 'demo', revision: 'v1' };
    const version = { metadata: { source } };
    expect(registeredExample(version, [model])).toBe(model);
    expect(registeredExample(version, [{ ...model, revision: 'v2' }])).toBeUndefined();
    expect(registeredExample({ metadata: {} }, [model])).toBeUndefined();
  });
});
