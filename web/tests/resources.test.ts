import { describe, expect, test } from 'vitest';
import { draftConfig, parseResources, resourcePlan } from '@/shared/domain/resources';
import type { StageCapacity } from '@/shared/domain/types';

const unknown: StageCapacity = { gpu_resource: null, capacities: null };
const draft = { cpu: '2', memory: '2.5', disk: '4.1' };

describe('resources', () => {
  const rates = {cpu:100, memory:10, disk:1, gpu:1000};
  test('prices rounded MiB, GPU allocations, nodes and free rates independently of availability', () => {
    const gpu = {...unknown, gpu_resource:'nvidia.com/gpu'};
    const workload = {config:{}};
    const single = resourcePlan('sft', gpu, workload, draft, rates);
    expect(single.cost).toEqual({cpu:200, memory:25, disk:4199/1024, gpu:1000, total:1225+4199/1024});
    const dual = resourcePlan('sft', unknown, {config:{workers:2}}, draft, rates);
    expect(dual.cost?.total).toBe((225+4199/1024)*2);
    expect(resourcePlan('sft', unknown, workload, draft, {cpu:0,memory:0,disk:0,gpu:0}).cost?.total).toBe(0);
    expect(resourcePlan('sft', unknown, workload, draft).cost).toBeNull();
    expect(resourcePlan('sft', unknown, workload, {...draft,cpu:''}, rates).cost).toBeNull();
    expect(resourcePlan('sft', gpu, {config:{workers:2}}, draft, rates).cost).toBeNull();
  });
  test('recommended resources change the preview and pinned resources hold it steady', () => {
    const workload = {config:{batch_size:4,sequence_length:256}};
    const base = resourcePlan('sft', unknown, {config:{}}, undefined, rates);
    const larger = resourcePlan('sft', unknown, workload, undefined, rates);
    expect(larger.cost!.total).toBeGreaterThan(base.cost!.total);
    const pinned = resourcePlan('sft', unknown, workload, base.fields, rates);
    expect(pinned.cost).toEqual(base.cost);
    expect(pinned.suggestedHourly).toBe(larger.cost?.total);
  });
  test('schedules a distributed request only if both nodes can fit a full worker', () => {
    const small = { cpu_cores: 1, memory_mib: 4096, disk_mib: 4096 };
    const large = { ...small, cpu_cores: 3 };
    const capacity = { ...unknown, capacities: [small, large] };
    const workload = { config: { workers: 2, batch_size: 4, sequence_length: 128 } };
    expect(resourcePlan('pretrain', capacity, workload).resources?.cpu_cores).toBe(1);
    const manual = { cpu: '2', memory:'2', disk:'2' };
    expect(resourcePlan('pretrain', capacity, workload, manual).resources).toBeNull();
    expect(resourcePlan('pretrain', capacity, {config:{workers:1}}, manual).resources).toBeTruthy();
    expect(resourcePlan('sft', {...capacity, capacities:[large]}, workload).resources).toBeNull();
  });
  test('custom CPU uses whole cores and GiB is rounded up to MiB', () => {
    expect(parseResources(draft)).toEqual({ cpu_cores: 2, memory_mib: 2560, disk_mib: 4199 });
    for (const cpu of ['', '0', '1.5', '-2', 'NaN', 'Infinity']) {
      expect(parseResources({ ...draft, cpu })).toBeNull();
    }
    expect(parseResources({ ...draft, disk: '0' })).toBeNull();
    expect(parseResources({ ...draft, memory: '-1' })).toBeNull();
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
      expect(current.recommended.memory).toBeGreaterThan(base.recommended.memory);
      expect(current.resources).toEqual(parseResources(draft));
    }
    const grpo = (n: number) => resourcePlan('grpo', unknown, { config: { num_generations: n } });
    expect(grpo(8).recommended.memory).toBeGreaterThan(grpo(2).recommended.memory);
    const prepare = (n: number) =>
      resourcePlan('prepare-model', unknown, { config: { shape: { n_layer: n, n_embd: 768 } } });
    expect(prepare(24).recommended.memory).toBeGreaterThan(prepare(1).recommended.memory);
  });

  test('all three requests must fit the same node, unavailable stages cannot submit', () => {
    const caps: StageCapacity = {
      ...unknown,
      capacities: [
        { cpu_cores: 1, memory_mib: 5000, disk_mib: 8192 },
        { cpu_cores: 2, memory_mib: 3000, disk_mib: 4000 },
      ],
    };
    const check = (capacity: StageCapacity | undefined, fields = draft) =>
      resourcePlan('sft', capacity, { config: {} }, fields).resources;
    expect(check(caps)).toBeNull();
    expect(check(caps, { ...draft, cpu: '1' })).toBeTruthy();
    expect(check(undefined)).toBeNull();
    expect(check({ ...caps, capacities: [] })).toBeNull();
  });

  test('advanced JSON changes the estimate and malformed drafts keep rendering', () => {
    const config = draftConfig({}, '{"max_rows_per_split":800000}', true);
    const plan = resourcePlan('import-dataset', unknown, { config });
    expect(plan.recommended.disk).toBeGreaterThan(resourcePlan('import-dataset', unknown, { config: {} }).recommended.disk);
    expect(draftConfig(config, '{', true)).toEqual({});
  });

  test('oversized estimates warn even when the user opts for a smaller allocation', () => {
    const caps: StageCapacity = { ...unknown, capacities: [{ cpu_cores: 2, memory_mib: 4096, disk_mib: 8192 }] };
    const workload = { config: {}, model: { parameters: 500e6 } };
    const automatic = resourcePlan('sft', caps, workload);
    expect(automatic.estimateTooLarge).toBe(true);
    expect(automatic.resources).toBeNull();
    const manual = resourcePlan('sft', caps, workload, draft);
    expect(manual.estimateTooLarge).toBe(true);
    expect(manual.resources).toEqual(parseResources(draft));
    expect(resourcePlan('sft', caps, { config: {} }, draft).estimateTooLarge).toBe(false);
  });
});
