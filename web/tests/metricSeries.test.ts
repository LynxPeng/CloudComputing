import { describe, expect, test } from 'vitest';
import {
  buildChartCards,
  formatAxisTick,
  formatSeriesValue,
  metricColor,
  prepareLine,
} from '@/features/tasks/model/metricSeries';
import type { MetricSeriesItem } from '@/shared/domain/types';

const samples = [1, 3, 4, 8, 10, 11, 13].map((step) => ({
  step,
  value: step * 2,
  timestamp: null,
  elapsed_seconds: null,
}));

describe('metricSeries', () => {
  test('downsampling alone leaves the path continuous', () => {
    const { lines } = prepareLine(samples);
    expect(lines).toEqual([samples]);
  });

  test('reported invalid steps split the raw and smoothed paths and reset the EMA', () => {
    const { invalid, segments, lines, smoothed } = prepareLine(samples, [12, 6, 5, 6], true);
    expect(invalid).toEqual([5, 6, 12]);
    expect(segments.map((group) => group.length)).toEqual([3, 3, 1]);
    expect(lines.map((group) => group[0].value)).toEqual([2, 16, 26]);
    expect(smoothed[1].value).not.toBe(samples[1].value);
    expect(smoothed.map((point) => point.step)).toEqual(samples.map((point) => point.step));
  });

  test('metric colors depend on the metric, including exceptions within a group', () => {
    expect(metricColor('loss', 'loss')).toBe('var(--accent)');
    expect(metricColor('grad_norm', 'gradient')).toBe('var(--ink-primary)');
    expect(metricColor('grad_nonfinite_fraction', 'gradient')).toBe('var(--crimson)');
    expect(metricColor('learning_rate', 'optimizer')).toBe('var(--waiting)');
    expect(metricColor('tokens_per_second', 'performance')).toBe('var(--teal)');
  });

  test('the two GRPO overview charts retain both reward signals, even when the logged loss is zero', () => {
    const metric = (label: string, group: MetricSeriesItem['group']): MetricSeriesItem => ({
      label, group, description: label, unit: 'scalar', count: 1, min: 0, max: 0, latest: 0,
      sampled: false, points: [{step:1,value:0,timestamp:null,elapsed_seconds:null}], invalid_steps: [],
    });
    const cards = buildChartCards({
      loss: metric('训练损失','loss'),
      'completions/mean_length': metric('completions/mean_length','grpo'),
      'rewards/example_1/mean': metric('rewards/example_1/mean','grpo'),
      reward_std: metric('奖励标准差','grpo'),
      reward: metric('总奖励','grpo'),
    });
    expect(cards.slice(0,2).map(c => c.title)).toEqual(['总奖励','奖励标准差']);
    expect(cards).toHaveLength(5);
    expect(cards.find(c => c.title === '平均生成长度')?.lines[0].key).toBe('completions/mean_length');
    expect(cards.find(c => c.title === 'example_1 · 奖励均值')?.lines[0].key).toBe('rewards/example_1/mean');
    expect(cards.find(c => c.title === '训练损失')?.lines[0].series.latest).toBe(0);
  });

  test('builds combined comparison cards and formats values/ticks from backend series', () => {
    const mk = (
      label: string,
      group: MetricSeriesItem['group'],
      unit: MetricSeriesItem['unit'],
      vals: number[],
    ): MetricSeriesItem => ({
      label,
      group,
      description: label,
      unit,
      count: vals.length,
      latest: vals[vals.length - 1],
      min: Math.min(...vals),
      max: Math.max(...vals),
      sampled: false,
      points: vals.map((value, i) => ({ step: i + 1, value, timestamp: null, elapsed_seconds: null })),
      invalid_steps: [],
    });
    const series: Record<string, MetricSeriesItem> = {
      loss: mk('训练损失', 'loss', 'scalar', [2.5, 1.8]),
      eval_loss: mk('验证损失', 'loss', 'scalar', [2.7, 2.1]),
      grad_norm: mk('裁剪前梯度', 'gradient', 'scalar', [1.2, 0.9]),
      grad_norm_post_clip: mk('裁剪后梯度', 'gradient', 'scalar', [1.0, 0.9]),
      gpu_allocated_bytes: mk('当前显存', 'resource', 'bytes', [1048576, 1048576]),
      gpu_peak_allocated_bytes: mk('峰值显存', 'resource', 'bytes', [2097152, 2097152]),
    };
    const cards = buildChartCards(series);
    expect(cards.map((c) => c.id)).toEqual(['combo-loss', 'combo-grad-norm', 'combo-gpu-mem']);
    expect(formatSeriesValue(2097152, 'bytes', 'gpu_peak_allocated_bytes')).toBe('2.0 MiB');
    expect(formatSeriesValue(0.0001, 'scalar', 'learning_rate')).toBe('1.00e-4');
    expect(formatAxisTick(1024 ** 3, 'bytes', 'gpu_allocated_bytes')).toBe('1.0G');
  });
});
