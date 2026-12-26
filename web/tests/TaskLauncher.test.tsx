import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test, vi } from 'vitest';
import { TaskLauncher } from '@/features/launcher';
import Gallery from '@/features/gallery/Gallery';
import { jsonResponse, renderWithProviders } from './testUtils';

const mockCapacities = {
  pretrain: { gpu_resource: null, capacities: [{ cpu_cores: 4, memory_mib: 8192, disk_mib: 16384 }] },
  'prepare-model': { gpu_resource: null, capacities: [{ cpu_cores: 4, memory_mib: 8192, disk_mib: 16384 }] },
  sft: { gpu_resource: null, capacities: [{ cpu_cores: 4, memory_mib: 8192, disk_mib: 16384 }] },
  'prepare-data': { gpu_resource: null, capacities: [{ cpu_cores: 4, memory_mib: 8192, disk_mib: 16384 }] },
  'import-model': { gpu_resource: null, capacities: [{ cpu_cores: 4, memory_mib: 8192, disk_mib: 16384 }] },
};

const mockSchema = {
  schema: {
    properties: {
      steps: { type: 'integer', default: 20, minimum: 1 },
      batch_size: { type: 'integer', default: 1, minimum: 1 },
    },
  },
  limits: { MAX_TRAIN_BATCH_SIZE: 8, MAX_SEQUENCE_LENGTH: 1024 },
};

const mockVersions = [
  {
    id: 'ver-raw-1',
    asset_id: 'asset-raw-1',
    name: 'tiny-raw-corpus',
    kind: 'dataset',
    version: 1,
    format: 'raw_dataset',
    source_run_id: null,
    source_attempt: null,
    step: null,
    metadata: { bytes: 1024 },
    created_at: '2026-12-20T00:00:00Z',
  },
  {
    id: 'ver-ds-1',
    asset_id: 'asset-ds-1',
    name: 'tiny-sft-data',
    kind: 'dataset',
    version: 1,
    format: 'prepared_dataset',
    source_run_id: null,
    source_attempt: null,
    step: null,
    metadata: { counts: { train: 100 } },
    created_at: '2026-12-20T00:00:00Z',
  },
  {
    id: 'ver-m-1',
    asset_id: 'asset-m-1',
    name: 'tiny-gpt2',
    kind: 'model',
    version: 1,
    format: 'model',
    source_run_id: null,
    source_attempt: null,
    step: null,
    metadata: { parameters: 1000000 },
    created_at: '2026-12-20T00:00:00Z',
  },
];

function mockLauncherFetch() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/api/container-capacity')) return jsonResponse(mockCapacities);
    if (url.endsWith('/api/gallery')) return jsonResponse({
      storage:'hdfs', architectures:[{name:'BERT', id:'bert', engine:'bert', version:2, n_positions:256,
        n_layer:3,n_embd:64,n_head:2,vocab_size:512,family:'BertLMHeadModel', description:'因果解码'}],
      sources:[{name:'raw', id:'addition', revision:'abc', metadata:{rows:2, fields:['text'],
        source:{}, preview:[{text:'hello'},{text:'world'}]}}],
    });
    if (url.endsWith('/api/gallery/addition/use?revision=abc')) return jsonResponse({id:'ver-raw-1'});
    if (url.includes('/api/assets?')) return jsonResponse([]);
    if (url.includes('/api/experiments?')) return jsonResponse([]);
    if (url.includes('/api/asset-versions?')) return jsonResponse(mockVersions);
    if (url.includes('/api/training/config-schema/')) return jsonResponse(mockSchema);
    if (url.endsWith('/api/tasks')) return jsonResponse({ id: 'task-created-1', experiment_id: null });
    if (url.endsWith('/api/experiments')) {
      return jsonResponse({
        id: 'exp-created-1',
        name: 'My E2E Pipeline',
        created_at: '2026-12-20T00:00:00Z',
        tasks: [{ id: 'task-0', stage: 'prepare-data', position: 0, status: 'waiting' }],
      });
    }
    return jsonResponse({ detail: `Unhandled ${url}` }, 404);
  });
}

describe('TaskLauncher & Composer interaction', () => {
  test('previews raw data and selects a private version for processing', async () => {
    const user = userEvent.setup();
    mockLauncherFetch();
    const launch = vi.fn();
    renderWithProviders(<Gallery models={false} onLaunch={launch} />);
    await user.click(await screen.findByText('样本 2'));
    expect(screen.getByText('world')).toBeInTheDocument();
    await user.click(screen.getByText('处理原始数据'));
    await waitFor(() => expect(launch).toHaveBeenCalledWith({
      mode:'task',stage:'prepare-data',inputs:{source:'ver-raw-1'},sourceFields:['text'],
    }));
  });

  test('sends the selected architecture and pins both upstream outputs when training on raw data', async () => {
    const user = userEvent.setup();
    const fetchMock = mockLauncherFetch();
    const launch = vi.fn();
    const gallery = renderWithProviders(<Gallery models onLaunch={launch} />);
    await user.click(await screen.findByText('配置训练'));
    await waitFor(() => expect(launch).toHaveBeenCalled());
    gallery.unmount();
    const created = vi.fn();
    renderWithProviders(<TaskLauncher isAdmin={false} preset={launch.mock.calls[0][0]} onClose={vi.fn()}
      onTaskCreated={vi.fn()} onPipelineCreated={created} />);
    const submit = await screen.findByText(/提交训练实验（共 3 个阶段）/);
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await waitFor(() => expect(created).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/api/experiments'));
    expect(JSON.parse(String(call![1]?.body)).tasks).toMatchObject([
      {stage:'prepare-data',inputs:{source:'ver-raw-1'}},
      {stage:'prepare-model',config:{architecture:'bert',gallery_id:'bert',gallery_version:2,
        shape:{n_layer:3,n_embd:64},vocab_size:512}, inputs:{dataset:{task_index:0}}},
      {stage:'pretrain',inputs:{dataset:{task_index:0},model:{task_index:1}}},
    ]);
  });

  test('submits a single SFT task after selecting required dataset and model inputs', async () => {
    const user = userEvent.setup();
    const fetchMock = mockLauncherFetch();
    const onTaskCreated = vi.fn();

    renderWithProviders(
      <TaskLauncher
        isAdmin={false}
        onClose={vi.fn()}
        onTaskCreated={onTaskCreated}
        onPipelineCreated={vi.fn()}
      />,
    );

    const datasetSelect = await screen.findByLabelText(/训练\/评估数据集/);
    const modelSelect = await screen.findByLabelText(/基础模型 \/ 检查点/);

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /tiny-sft-data/ })).toBeInTheDocument();
    });

    await user.selectOptions(datasetSelect, 'ver:ver-ds-1');
    await user.selectOptions(modelSelect, 'ver:ver-m-1');
    await user.click(screen.getByRole('button', { name: '提交指令微调任务' }));

    await waitFor(() => expect(onTaskCreated).toHaveBeenCalledWith('task-created-1', null));
    const submitCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/api/tasks'));
    expect(submitCall).toBeTruthy();
    const body = JSON.parse(String(submitCall![1]?.body));
    expect(body.stage).toBe('sft');
    expect(body.inputs).toEqual({ dataset: 'ver-ds-1', model: 'ver-m-1' });
    expect(body.resources).toMatchObject({ cpu_cores: expect.any(Number), memory_mib: expect.any(Number) });
  });

  test('validates malformed JSON when switching back from JSON mode to form mode', async () => {
    const user = userEvent.setup();
    mockLauncherFetch();

    renderWithProviders(
      <TaskLauncher
        isAdmin={false}
        onClose={vi.fn()}
        onTaskCreated={vi.fn()}
        onPipelineCreated={vi.fn()}
      />,
    );

    await screen.findByRole('button', { name: '高级 JSON' });
    await user.click(screen.getByRole('button', { name: '高级 JSON' }));
    const textarea = screen.getByLabelText('原始配置 JSON');
    await user.clear(textarea);
    await user.type(textarea, '{{not-valid');
    await user.click(screen.getByRole('button', { name: '可视化表单' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('JSON 格式有误');
  });

  test('switches to Composer mode and submits an atomic experiment batch with explicit inputs', async () => {
    const user = userEvent.setup();
    const fetchMock = mockLauncherFetch();
    const onPipelineCreated = vi.fn();

    renderWithProviders(
      <TaskLauncher
        isAdmin={false}
        onClose={vi.fn()}
        onTaskCreated={vi.fn()}
        onPipelineCreated={onPipelineCreated}
      />,
    );

    await user.click(screen.getByRole('button', { name: '训练流水线' }));
    expect(screen.getByRole('heading', { name: '新建训练流水线' })).toBeInTheDocument();

    await user.type(screen.getByLabelText('实验名称'), 'My E2E Pipeline');
    const sourceSelect = await screen.findByLabelText(/原始数据集/);
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /tiny-raw-corpus/ })).toBeInTheDocument();
    });
    await user.selectOptions(sourceSelect, 'ver:ver-raw-1');

    const submitBtn = screen.getByRole('button', { name: /提交训练实验/ });
    await waitFor(() => expect(submitBtn).toBeEnabled());
    await user.click(submitBtn);

    await waitFor(() =>
      expect(onPipelineCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'exp-created-1', name: 'My E2E Pipeline' })),
    );
    const submitCall = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/api/experiments') && init?.method === 'POST');
    expect(submitCall).toBeTruthy();
    const body = JSON.parse(String(submitCall![1]?.body));
    expect(body.tasks).toHaveLength(1);
    expect(body.tasks[0]).toMatchObject({ stage: 'prepare-data', inputs: { source: 'ver-raw-1' } });
  });
});
