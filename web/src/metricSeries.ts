import type { MetricSeriesGroup, MetricSeriesPoint } from './types';

export function metricColor(key: string, group: MetricSeriesGroup) {
  if (key.includes('nonfinite')) return 'var(--crimson)';
  if (key.includes('learning_rate')) return 'var(--waiting)';
  if (key.includes('per_second') || group === 'performance') return 'var(--teal)';
  if (key.includes('grad') || group === 'gradient' || group === 'resource') return 'var(--ink-primary)';
  return 'var(--accent)';
}

function computeEma(points: MetricSeriesPoint[], alpha = 0.32): MetricSeriesPoint[] {
  if (points.length <= 2) return points;
  let acc = points[0].value;
  return points.map((p, idx) => {
    if (idx === 0) return p;
    acc = alpha * p.value + (1 - alpha) * acc;
    return { ...p, value: acc };
  });
}

export function prepareLine(raw: MetricSeriesPoint[], invalidSteps: number[] = [], smooth = false) {
  // Only explicit non-finite records break a path. Downsampling also skips steps.
  const invalid = [...new Set(invalidSteps)].sort((a, b) => a - b);

  const segments: MetricSeriesPoint[][] = [];
  let cursor = 0;
  for (const point of raw) {
    const before = cursor;
    while (cursor < invalid.length && invalid[cursor] < point.step) cursor++;
    if (!segments.length || cursor !== before) segments.push([]);
    segments[segments.length - 1].push(point);
  }
  const lines = smooth ? segments.map((segment) => computeEma(segment)) : segments;
  return { raw, invalid, segments, lines, smoothed: lines.flat() };
}
