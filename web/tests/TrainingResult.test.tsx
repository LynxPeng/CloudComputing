import { render, screen, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { ResultView } from '@/features/tasks/ui/ResultView';
import type { Run } from '@/shared/domain/types';

const run: Run = {
  id: 'run', stage: 'pretrain', status: 'succeeded', attempt: 1,
  config: { workers: 2, dataset_storage: 'hdfs' },
};
const rank0 = { rank: 0, node: 'worker-a', step: 120, sha256: 'a'.repeat(64) };
const rank1 = { ...rank0, rank: 1, node: 'worker-b' };

test('shows actual DDP placement, verified weights and HDFS input without exposing file paths', () => {
  const result = {
    device: 'cpu', steps: 120, sample_source: 'hdfs',
    distributed: { backend: 'gloo', world_size: 2, replicas: [rank0, rank1] },
    hdfs: { train: { bytes: 2048, path: '/private/train', sha256: 'b'.repeat(64) } },
  };
  render(<ResultView run={{...run,result}} />);
  const replicas = within(screen.getByRole('table', {name:/分布式训练/}));
  expect(replicas.getByText('worker-a')).toBeVisible();
  expect(replicas.getByText('worker-b')).toBeVisible();
  expect(replicas.getAllByText('120')).toHaveLength(2);
  expect(screen.getByText(/权重一致/)).toBeVisible();
  expect(screen.getByText(/HDFS/)).toBeVisible();
  expect(screen.queryByText('/private/train')).not.toBeInTheDocument();
});

test.each([[rank0], [rank0, {...rank1, sha256:'b'.repeat(64)}], [rank0, {...rank1, step:119}],
  [rank0, {...rank1, node:rank0.node}]])('does not confirm synchronization on incomplete or inconsistent evidence %j', (...replicas) => {
  render(<ResultView run={{...run, result:{steps:120, distributed:{world_size:2,replicas}}}} />);
  expect(screen.queryByText(/权重一致/)).not.toBeInTheDocument();
});

test('never labels an unknown device as an accelerator or infers execution from submitted settings', () => {
  render(<ResultView run={{...run,result:{steps:120}}} />);
  expect(screen.queryByText('GPU 加速')).not.toBeInTheDocument();
  expect(screen.queryByText(/权重一致/)).not.toBeInTheDocument();
  expect(screen.queryByText(/HDFS/)).not.toBeInTheDocument();
});

test('does not describe unchanged perplexity as an improvement', () => {
  const metrics = {perplexity: 2.5};
  render(<ResultView run={{...run,stage:'evaluate',result:{metric:'perplexity', metrics, baseline:{metrics}}}} />);
  expect(screen.getByText('持平')).toBeVisible();
  expect(screen.queryByText(/更优/)).not.toBeInTheDocument();
});

test('presents the absolute difference in exact match rates in percentage points', () => {
  const result = {metric:'exact_match', metrics:{exact_match:0.6}, baseline:{metrics:{exact_match:0.4}}};
  render(<ResultView run={{...run,stage:'evaluate',result}} />);
  expect(screen.getByText('匹配率变化')).toBeVisible();
  expect(screen.getByText('+20.0 个百分点')).toBeVisible();
});
