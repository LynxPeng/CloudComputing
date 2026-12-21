import assert from 'node:assert/strict';
import test from 'node:test';
import { supportsExample, registeredExample } from '../src/officialExamples.ts';

const model = { kind: 'model', id: 'demo', revision: 'v1' };
const corpus = { kind: 'dataset', metadata: { fields: ['text'] } };
const instructions = { kind: 'dataset', metadata: { fields: ['text', 'prompt', 'completion'] } };

test('official options follow the input slot, stage and metric', () => {
  assert.equal(supportsExample(model, 'model', 'sft'), true);
  assert.equal(supportsExample(model, 'baseline', 'evaluate'), true);
  assert.equal(supportsExample(model, 'dataset', 'sft'), false);
  assert.equal(supportsExample(corpus, 'source', 'prepare-data'), false);
  for (const stage of ['prepare-model', 'pretrain', 'continue-pretrain', 'evaluate']) {
    assert.equal(supportsExample(corpus, 'dataset', stage), true);
  }
  for (const stage of ['sft', 'grpo', 'evaluate']) {
    assert.equal(supportsExample(corpus, 'dataset', stage, 'exact_match'), false);
    assert.equal(supportsExample(instructions, 'dataset', stage, 'exact_match'), true);
  }
});

test('only official versions with matching content resolve to the active example', () => {
  const source = { provider: 'traincloud', example_id: 'demo', revision: 'v1' };
  const version = { metadata: { source } };
  assert.equal(registeredExample(version, [model]), model);
  assert.equal(registeredExample(version, [{ ...model, revision: 'v2' }]), undefined);
  assert.equal(registeredExample({ name: 'demo', metadata: {} }, [model]), undefined);
});
