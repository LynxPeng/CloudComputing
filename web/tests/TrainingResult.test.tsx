import { render, screen, within } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { ResultView } from '@/features/tasks/ui/ResultView';
import { RunObservations } from '@/features/tasks/ui/RunObservations';
import type { Run } from '@/shared/domain/types';
import { jsonResponse, renderWithProviders } from './testUtils';

const run: Run = {
  id: 'run', stage: 'pretrain', status: 'succeeded', attempt: 1,
  virtual_output: {task_id: 'run', format: 'model', version_id: 'v1'},
  resources: {cpu_cores: 2, memory_mib: 4096, disk_mib: 8192, gpu_resource: null},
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

test('discloses partial benchmarks, subject counts and invalid answers', () => {
  const result = {metric:'gsm8k', primary_metric:'accuracy',sample_only:true,available_samples:7,
    metrics:{accuracy:0.25,correct:1,samples:4,unparsed:2,subjects:{gsm8k:{samples:4,correct:1,accuracy:.25}}}};
  render(<ResultView run={{...run,stage:'evaluate',result}} />);
  expect(screen.getByText(/小样本|部分样本/)).toBeVisible();
  expect(screen.getByText(/未解析.*2/)).toBeVisible();
  expect(screen.getByRole('table',{name:'分科评测结果'})).toHaveTextContent(/gsm8k.*1.*4.*25.00%/);
});

test('shows actual adapter size and preserves units for custom scores and ROUGE', () => {
  const {rerender} = render(<ResultView run={{...run,stage:'sft',result:{training_method:'qlora',trainable_parameters:256}}} />);
  expect(screen.getByText(/QLoRA/)).toBeVisible();
  expect(screen.getByText(/可训练.*256/)).toBeVisible();
  rerender(<ResultView run={{...run,stage:'evaluate',result:{metric:'python',primary_metric:'score',
    metrics:{score:6.5},higher_is_better:false,baseline:{metrics:{score:7}}}}} />);
  expect(screen.getByText(/Python.*越低越好/)).toBeVisible();
  expect(screen.queryByText('650.00%')).toBeNull();
  rerender(<ResultView run={{...run,stage:'evaluate',result:{metric:'rouge',primary_metric:'rougeL',
    metrics:{rouge1:.5,rouge2:0,rougeL:.4,samples:20},available_samples:100}}} />);
  expect(screen.getByText(/ROUGE-L/)).toBeVisible();
  expect(screen.getByText('40.00%')).toBeVisible();
  expect(screen.getByText(/ROUGE-2.*0.00%/)).toBeVisible();
  expect(screen.getByText(/20 \/ 100/)).toBeVisible();
});

test('GRPO labels saved samples by completed updates and distinguishes matches from custom scores', async () => {
  const sample = {prompt:'q', completion:'a', truncated:false};
  vi.spyOn(globalThis,'fetch').mockImplementation(async () => jsonResponse({
    log:'', log_truncated:false, rollouts:[
      {...sample, step:0, rewards:{exact_match_1:0, python_2:-1}},
      {...sample, step:3, rewards:{exact_match_1:1, python_2:0}},
    ],
  }));
  renderWithProviders(<RunObservations run={{...run,stage:'grpo'}} />);
  expect(await screen.findByText('首次更新前采样')).toBeVisible();
  expect(screen.getByText('完成 3 步后采样')).toBeVisible();
  const rows = screen.getAllByRole('article');
  expect(rows[0]).toHaveTextContent(/未命中.*0\.000/);
  expect(rows[0]).toHaveTextContent(/python_2.*-1\.000/);
  expect(rows[0].querySelector('.pill-success')).toBeNull();
  expect(rows[1].querySelector('.pill-success')).toHaveTextContent(/命中.*1\.000/);
});
