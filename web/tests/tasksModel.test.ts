import { describe, expect, test } from 'vitest';
import { parseLogLines } from '@/features/tasks/model/parseLogLines';
import { resolveBlockingUpstream } from '@/features/tasks/model/resolveUpstream';
import type { ExperimentDetail, TaskDetail } from '@/shared/domain/types';

describe('tasks pure domain models', () => {
  test('parses structured JSONL worker events and detects plain-text error lines', () => {
    const log = [
      JSON.stringify({ event: 'worker_started', stage: 'sft', attempt: 2 }),
      JSON.stringify({ event: 'metric', step: 10, loss: 1.23456, grad_norm: 0.4567 }),
      JSON.stringify({ event: 'result_committed' }),
      JSON.stringify({ event: 'tracking_error', type: 'TimeoutError' }),
      'RuntimeError: CUDA out of memory',
      'ordinary info line',
    ].join('\n');

    const lines = parseLogLines(log);
    expect(lines).toHaveLength(6);
    expect(lines[0]).toMatchObject({ kind: 'event', badge: '作业启动', tone: 'active' });
    expect(lines[1]).toMatchObject({ kind: 'event', badge: '指标上报' });
    expect(lines[2]).toMatchObject({ kind: 'event', badge: '产物已提交', tone: 'success' });
    expect(lines[3]).toMatchObject({ kind: 'event', badge: '归档警告', tone: 'warn' });
    expect(lines[4]).toEqual({ kind: 'text', text: 'RuntimeError: CUDA out of memory', isError: true });
    expect(lines[5]).toEqual({ kind: 'text', text: 'ordinary info line', isError: false });
  });

  test('resolves blocking upstream causes from queue input_tasks', () => {
    const resources = {cpu_cores: 1, memory_mib: 2048, disk_mib: 4096, gpu_resource: null};
    const blockedTask: TaskDetail = {
      owner_id: 'me', position: 1, resources,
      virtual_output: {task_id: 't-2', format: 'model', version_id: null},
      id: 't-2',
      experiment_id: 'exp-1',
      stage: 'sft',
      status: 'blocked',
      attempt: 1,
      config: {},
      inputs: {},
      outputs: [],
      input_tasks: { model: 't-1' },
    };
    const queueExp: ExperimentDetail = {
      id: 'exp-1',
      name: 'Queue',
      owner_id: 'me', started_at: '2026-12-20T00:00:00Z', revision: 3, max_parallelism: 2,
      created_at: '2026-12-20T00:00:00Z',
      tasks: [
        { id: 't-1', stage: 'pretrain', resources, virtual_output: {task_id: 't-1', format: 'model', version_id: null},
           status: 'failed', attempt: 1, config: {}, position: 0, layer: 0, input_tasks: {} },
        { ...blockedTask, position: 1, layer: 1 },
      ],
    };
    expect(resolveBlockingUpstream(blockedTask, queueExp, [])).toEqual(['基础模型 / 检查点：预训练（运行失败）']);
  });
});
