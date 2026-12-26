import { expect, test } from 'vitest';
import { appendFrame, type LiveData } from '@/features/tasks/api/useTaskStream';

test('SSE replay retains invalid steps and skips duplicate log chunks', () => {
  const empty: LiveData = { id: 0, key: 'task:1', fresh: false };
  const log = { id: 1, kind: 'log', payload: { text: '开始' }, analysis: {} };
  let state = appendFrame(appendFrame(empty, log, 1), log, 1);
  expect(state.log).toBe('开始');
  state = appendFrame(state, {
    id: 2, kind: 'metric', payload: { step: 8 }, invalid_metrics: { loss: [8] }, analysis: { alerts: ['nonfinite'] },
  }, 1);
  expect(state.metrics?.invalid_metrics?.loss).toEqual([8]);
  expect(state.warnings?.nonfinite).toBe(8);
  const latest = appendFrame(state, {
    id: 4, kind: 'usage', payload: { settled: true, credits: 2 }, analysis: { estimate: 2, reconciled: true },
  }, 1);
  expect(appendFrame(latest, log, 1)).toBe(latest);
  expect(latest.charge?.credits).toBe(2);
});
