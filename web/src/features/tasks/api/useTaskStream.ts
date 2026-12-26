import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, apiResponse } from '@/shared/api/client';
import type { MetricSeriesResponse } from '@/shared/domain/types';
import { taskKeys } from './tasksApi';

type Analysis = {
  mean_loss?: number;
  mean_steps_per_second?: number;
  alerts?: string[];
  reconciled?: boolean;
  estimate?: number | null;
};
type Frame = {
  id: number;
  kind: string;
  payload: { text?: string; settled?: boolean; credits?: number | null; step?: number };
  series?: MetricSeriesResponse['series'];
  invalid_metrics?: Record<string, number[]>;
  analysis: Analysis;
};

export type LiveData = {
  key: string;
  id: number;
  fresh: boolean;
  log?: string;
  truncated?: boolean;
  metrics?: MetricSeriesResponse;
  window?: Analysis;
  charge?: Analysis & Frame['payload'];
  warnings?: Record<string, number | undefined>;
};

export function appendFrame(prev: LiveData, row: Frame, attempt: number): LiveData {
  if (row.id <= prev.id) return prev;
  const next = { ...prev, id: row.id, fresh: true };
  if (row.kind === 'usage') next.charge = { ...row.payload, ...row.analysis };
  if (row.kind === 'log') {
    const content = (prev.log ?? '') + row.payload.text;
    next.log = content.slice(-65536);
    next.truncated = prev.truncated || content.length > 65536;
  }
  if (row.kind === 'metric') {
    const series = { ...prev.metrics?.series };
    const invalid = { ...prev.metrics?.invalid_metrics };
    for (const [key, steps] of Object.entries(row.invalid_metrics ?? {})) {
      invalid[key] = [...(invalid[key] ?? []), ...steps].slice(-600);
    }
    for (const [key, item] of Object.entries(row.series ?? {})) {
      const old = series[key];
      series[key] = old
        ? {
            ...item,
            count: old.count + item.count,
            min: Math.min(old.min, item.min),
            max: Math.max(old.max, item.max),
            sampled: old.count >= 600,
            points: [...old.points, ...item.points].slice(-600),
          }
        : item;
    }
    next.metrics = { attempt, x_axis: 'step', sampling: 'tail', series, invalid_metrics: invalid };
    if ('mean_loss' in row.analysis) next.window = row.analysis;
    for (const code of row.analysis.alerts ?? []) {
      next.warnings = { ...next.warnings, [code]: row.payload.step };
    }
  }
  return next;
}

export function useTaskStream(id?: string, attempt?: number) {
  const client = useQueryClient();
  const [value, setValue] = useState<LiveData>();
  const key = id + ':' + attempt;
  useEffect(() => {
    if (!id || !attempt) return;
    const controller = new AbortController();
    const signal = controller.signal;
    let state: LiveData = { key, id: 0, fresh: false };
    let retry: number | undefined;
    let stale: number | undefined;
    const fallback = () => {
      state = { ...state, fresh: false };
      if (!signal.aborted) setValue(state);
    };
    async function subscribe(task: string, n: number) {
      try {
        const res = await apiResponse(`/tasks/${task}/stream?attempt=${n}&after=${state.id}`, { signal });
        const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        while (!signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += chunk.value;
          const frames = buffer.split('\n\n');
          buffer = frames.pop()!;
          for (const frame of frames) {
            if (frame.startsWith(':')) continue;
            if (/^event: (disabled|closed)/.test(frame)) return;
            const line = frame.split('\n').find((part) => part.startsWith('data: '));
            if (!line) continue;
            const row: Frame = JSON.parse(line.slice(6));
            state = appendFrame(state, row, n);
            if (row.kind === 'status' || row.kind === 'end') {
              void client.invalidateQueries({ queryKey: taskKeys.detail(task) });
            }
            if (row.kind === 'end') {
              void client.invalidateQueries({ queryKey: taskKeys.metricSeries(task, n) });
              void client.invalidateQueries({ queryKey: taskKeys.observations(task, n) });
              fallback();
              return;
            }
          }
          if (!signal.aborted && state.id) {
            setValue(state);
            if (frames.some((frame) => frame.startsWith('id: '))) {
              window.clearTimeout(stale);
              stale = window.setTimeout(fallback, 8000);
            }
          }
        }
      } catch (error) {
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) return;
      }
      if (!signal.aborted) {
        fallback();
        retry = window.setTimeout(() => void subscribe(task, n), 2000);
      }
    }
    void subscribe(id, attempt);
    return () => {
      controller.abort();
      window.clearTimeout(retry);
      window.clearTimeout(stale);
    };
  }, [id, attempt, key, client]);
  return value?.key === key ? value : undefined;
}
