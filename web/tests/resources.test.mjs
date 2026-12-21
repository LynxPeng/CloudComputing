import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftConfig, parseResources, resourcePlan } from '../src/resources.ts';

const unknown = { gpu_resource: null, capacities: null };
const draft = { cpu: '2', memory: '2.5', disk: '4.1' };

test('custom CPU uses whole cores and GiB is rounded up to MiB', () => {
  assert.deepEqual(parseResources(draft), { cpu_cores: 2, memory_mib: 2560, disk_mib: 4199 });
  for (const cpu of ['', '0', '1.5', '-2', 'NaN', 'Infinity']) assert.equal(parseResources({ ...draft, cpu }), null);
  assert.equal(parseResources({ ...draft, disk: '0' }), null);
  assert.equal(parseResources({ ...draft, memory: '-1' }), null);
});

test('estimates follow model size, input rows, token load and generations while edits stick', () => {
  const small = { config: { batch_size: 1 }, model: { parameters: 1e6 } };
  const base = resourcePlan('sft', unknown, small);
  for (const workload of [
    { ...small, config: { batch_size: 4, sequence_length: 512 } },
    { ...small, model: { parameters: 90e6 } },
    { ...small, dataset: { counts: { train: 1000000 } } },
  ]) {
    const current = resourcePlan('sft', unknown, workload, draft);
    assert.ok(current.recommended.memory > base.recommended.memory);
    assert.deepEqual(current.resources, parseResources(draft));
  }
  const grpo = n => resourcePlan('grpo', unknown, { config: { num_generations: n } });
  assert.ok(grpo(8).recommended.memory > grpo(2).recommended.memory);
  const prepare = n => resourcePlan('prepare-model', unknown, { config: { gpt2: { n_layer: n, n_embd: 768 } } });
  assert.ok(prepare(24).recommended.memory > prepare(1).recommended.memory);
});

test('all three requests must fit the same node, unavailable stages cannot submit', () => {
  const caps = { ...unknown, capacities: [
    { cpu_cores: 1, memory_mib: 5000, disk_mib: 8192 },
    { cpu_cores: 2, memory_mib: 3000, disk_mib: 4000 },
  ] };
  const check = (capacity, fields = draft) => resourcePlan('sft', capacity, { config: {} }, fields).resources;
  assert.equal(check(caps), null);
  assert.ok(check(caps, { ...draft, cpu: '1' }));
  assert.equal(check(undefined), null);
  assert.equal(check({ ...caps, capacities: [] }), null);
});

test('advanced JSON changes the estimate and malformed drafts keep rendering', () => {
  const config = draftConfig({}, '{"max_rows_per_split":800000}', true);
  const plan = resourcePlan('import-dataset', unknown, { config });
  assert.ok(plan.recommended.disk > resourcePlan('import-dataset', unknown, { config: {} }).recommended.disk);
  assert.deepEqual(draftConfig(config, '{', true), {});
});

test('oversized estimates warn even when the user opts for a smaller allocation', () => {
  const caps = { ...unknown, capacities: [{ cpu_cores: 2, memory_mib: 4096, disk_mib: 8192 }] };
  const workload = { config: {}, model: { parameters: 500e6 } };
  const automatic = resourcePlan('sft', caps, workload);
  assert.equal(automatic.estimateTooLarge, true);
  assert.equal(automatic.resources, null);
  const manual = resourcePlan('sft', caps, workload, draft);
  assert.equal(manual.estimateTooLarge, true);
  assert.deepEqual(manual.resources, parseResources(draft));
  assert.equal(resourcePlan('sft', caps, { config: {} }, draft).estimateTooLarge, false);
});
