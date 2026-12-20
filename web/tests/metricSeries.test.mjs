import assert from 'node:assert/strict';
import test from 'node:test';
import { metricColor, prepareLine } from '../src/metricSeries.ts';

const samples = [1, 3, 4, 8, 10, 11, 13].map(step => ({
  step,
  value: step * 2,
  timestamp: null,
  elapsed_seconds: null,
}));

test('downsampling alone leaves the path continuous', () => {
  const { lines } = prepareLine(samples);
  assert.deepEqual(lines, [samples]);
});

test('reported invalid steps split the raw and smoothed paths and reset the EMA', () => {
  const { invalid, segments, lines, smoothed } = prepareLine(samples, [12, 6, 5, 6], true);
  assert.deepEqual(invalid, [5, 6, 12]);
  assert.deepEqual(segments.map(group => group.length), [3, 3, 1]);
  assert.deepEqual(lines.map(group => group[0].value), [2, 16, 26]);
  assert.notEqual(smoothed[1].value, samples[1].value);
  assert.deepEqual(smoothed.map(point => point.step), samples.map(point => point.step));
});

test('metric colors depend on the metric, including exceptions within a group', () => {
  assert.equal(metricColor('loss', 'loss'), 'var(--accent)');
  assert.equal(metricColor('grad_norm', 'gradient'), 'var(--ink-primary)');
  assert.equal(metricColor('grad_nonfinite_fraction', 'gradient'), 'var(--crimson)');
  assert.equal(metricColor('learning_rate', 'optimizer'), 'var(--waiting)');
  assert.equal(metricColor('tokens_per_second', 'performance'), 'var(--teal)');
});
