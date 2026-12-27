import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test, vi } from 'vitest';
import { TaskLauncher } from '@/features/launcher';
import Gallery from '@/features/gallery/Gallery';
import { jsonResponse, renderWithProviders } from './testUtils';

const mockCapacities = {
  'continue-pretrain': { gpu_resource: null, capacities: [{ cpu_cores: 4, memory_mib: 8192, disk_mib: 16384 }] },
  grpo: { gpu_resource: null, capacities: [{ cpu_cores: 4, memory_mib: 8192, disk_mib: 16384 }] },
  evaluate: { gpu_resource: null, capacities: [{ cpu_cores: 4, memory_mib: 8192, disk_mib: 16384 }] },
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
      max_prompt_length: { type: 'integer', minimum: 1, default: 256 },
      max_completion_length: { type: 'integer', minimum: 1, default: 32 },
    },
  },
  limits: { MAX_TRAIN_BATCH_SIZE: 4, MAX_SEQUENCE_LENGTH: 256 },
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
    metadata: { bytes: 1024, fields: ['text','prompt','completion','target'] },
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
        n_layer:3,n_embd:64,n_head:2,vocab_size:512,family:'BertLMHeadModel', description:'因果解码'},
      {name:'nanoGPT', id:'gpt2', engine:'gpt2', version:1, n_positions:256,
        n_layer:2,n_embd:128,n_head:4,vocab_size:2048,family:'GPT-2', description:'因果语言模型'}],
      sources:[{name:'raw', id:'addition', revision:'abc', metadata:{rows:2, fields:['text'],
        source:{}, preview:[{text:'hello'},{text:'world'}]}}],
    });
    if (url.endsWith('/api/gallery/addition/use?revision=abc')) return jsonResponse({id:'ver-raw-1'});
    if (url.includes('/api/assets?')) return jsonResponse([]);
    if (url.includes('/api/experiments?')) return jsonResponse([]);
    if (url.includes('/api/asset-versions?')) return jsonResponse(mockVersions);
    if (url.endsWith('/api/training/config-schema/grpo')) return jsonResponse(mockSchema);
    if (url.includes('/api/training/config-schema/')) return jsonResponse({
      ...mockSchema, schema: { properties: { steps: mockSchema.schema.properties.steps, batch_size: mockSchema.schema.properties.batch_size } },
    });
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
  async function openPipeline() {
    const fetchMock = mockLauncherFetch();
    renderWithProviders(<TaskLauncher isAdmin={false} onClose={vi.fn()}
      onTaskCreated={vi.fn()} onPipelineCreated={vi.fn()} />);
    fireEvent.click(screen.getByText('训练流水线'));
    await screen.findByText(/tiny-raw-corpus/);
    fireEvent.change(screen.getByLabelText('实验名称'), {target:{value:'Seven stages'}});
    const source = screen.getByLabelText(/原始数据集/);
    fireEvent.change(source, {target:{value:'ver:ver-raw-1'}});
    fireEvent.click(screen.getByText('全部七阶段'));
    await screen.findByLabelText('最大提示词长度');
    return { source, fetchMock };
  }

  test('the seven-stage template entry opens all stages without another preset click', async () => {
    mockLauncherFetch();
    renderWithProviders(<TaskLauncher isAdmin={false} preset={{mode:'pipeline'}} onClose={vi.fn()}
      onTaskCreated={vi.fn()} onPipelineCreated={vi.fn()} />);
    await screen.findByText(/tiny-raw-corpus/);
    expect(screen.getByText('提交训练实验（共 7 个阶段）')).toBeInTheDocument();
  });

  test('review reflects the resolved stage dependencies, dataset override, baseline and edited training steps', async () => {
    await openPipeline();
    fireEvent.change(screen.getByLabelText(/对比基线模型/),{target:{value:'step:2'}});
    fireEvent.change(screen.getAllByLabelText(/训练\/评估数据集/).at(-1)!, {target:{value:'ver:ver-ds-1'}});
    fireEvent.change(screen.getAllByLabelText('训练总步数')[0], {target:{value:'37'}});
    const rows = within(screen.getByRole('table', {name:'流水线核对'})).getAllByRole('row');
    expect(rows).toHaveLength(8);
    expect(rows[1]).toHaveTextContent('tiny-raw-corpus');
    expect(rows[2]).toHaveTextContent('GPT-2');
    expect(rows[3]).toHaveTextContent('37 步');
    expect(rows[7]).toHaveTextContent('tiny-sft-data');
    expect(rows[7]).toHaveTextContent(/GRPO 对齐.*基线.*预训练/);
    expect(within(rows[7]).getByRole('button')).toBeEnabled();
  });

  test('exact match evaluates the same plain prompts used for training without stale perplexity settings', async () => {
    const { fetchMock } = await openPipeline();
    fireEvent.click(screen.getByText('保留全部字段'));
    fireEvent.change(screen.getByLabelText('评估指标'), {target:{value:'exact_match'}});
    fireEvent.change(screen.getByLabelText('评估提示模板'), {target:{value:'{prompt}'}});
    fireEvent.change(screen.getByLabelText('参考答案字段'), {target:{value:'target'}});
    fireEvent.change(screen.getByLabelText('最大生成 Token 数'), {target:{value:'4'}});
    fireEvent.click(screen.getByText(/提交训练实验/));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/api/experiments'));
      expect(call).toBeDefined();
      expect(JSON.parse(String(call![1]?.body)).tasks[6].config).toEqual({
        split:'test', metric:'exact_match', max_new_tokens:4, prompt_template:'{prompt}', target_field:'target',
      });
    });
  });

  test('invalid prompt templates cannot start a long queue before failing at evaluation', async () => {
    await openPipeline();
    fireEvent.click(screen.getByText('保留全部字段'));
    fireEvent.change(screen.getByLabelText('评估指标'), {target:{value:'exact_match'}});
    fireEvent.change(screen.getByLabelText('评估提示模板'), {target:{value:'{prompt} {prompt}'}});
    fireEvent.click(screen.getByText(/提交训练实验/));
    expect(await screen.findByRole('alert')).toHaveTextContent(/评估与交付.*\{prompt\}/);
  });

  test('expanding a draft preserves the chosen source and leaves optional baseline unset', async () => {
    const { source, fetchMock } = await openPipeline();
    expect(source).toHaveValue('ver:ver-raw-1');
    expect(screen.getByLabelText(/对比基线模型/)).toHaveValue('');
    fireEvent.click(screen.getByText('保留全部字段'));
    fireEvent.click(screen.getByText(/提交训练实验/));
    const submit = await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/api/experiments'));
      expect(call).toBeDefined();
      return JSON.parse(String(call![1]?.body));
    });
    expect(submit.tasks[0].inputs).toEqual({source:'ver-raw-1'});
    expect(submit.tasks[6].inputs).toEqual({dataset:{task_index:0},model:{task_index:5}});
  });

  test('reindexes an explicit baseline and preserves fixed dataset versions when toggling stages', async () => {
    await openPipeline();
    const baseline = screen.getByLabelText(/对比基线模型/);
    const evaluationData = screen.getAllByLabelText(/训练\/评估数据集/).at(-1)!;
    fireEvent.change(baseline,{target:{value:'step:3'}});
    fireEvent.change(evaluationData,{target:{value:'ver:ver-ds-1'}});
    fireEvent.click(screen.getByRole('checkbox',{name:/分词与模型/}));
    expect(baseline).toHaveValue('step:2');
    expect(evaluationData).toHaveValue('ver:ver-ds-1');
    fireEvent.click(screen.getByRole('checkbox',{name:/继续预训练/}));
    expect(baseline).toHaveValue('');
  });

  test('keeps GRPO defaults within the deployment budget and blocks excessive combined lengths', async () => {
    await openPipeline();
    const prompt = screen.getByLabelText<HTMLInputElement>('最大提示词长度');
    const completion = screen.getByLabelText<HTMLInputElement>('最大生成长度');
    expect(prompt.valueAsNumber + completion.valueAsNumber).toBeLessThanOrEqual(256);
    fireEvent.change(prompt, {target:{value:'256'}});
    expect(screen.getByText(/提示词.*生成.*256/)).toBeInTheDocument();
    expect(within(screen.getByRole('table', {name:'流水线核对'})).getByText('请检查生成参数')).toBeVisible();
    expect(screen.getByText(/提交训练实验/)).toBeDisabled();
    fireEvent.change(prompt, {target:{value:'64'}});
    expect(screen.getByText(/提交训练实验/)).toBeEnabled();
  });

  test('validates the selected upstream context in advanced mode without constraining unrelated models', async () => {
    await openPipeline();
    fireEvent.change(screen.getByLabelText('上下文长度'), {target:{value:'128'}});
    fireEvent.click(screen.getAllByText('高级 JSON')[5]);
    fireEvent.change(screen.getByLabelText('原始 JSON 配置'), {
      target:{value:JSON.stringify({max_prompt_length:120,max_completion_length:16,rewards:[{type:'unique_characters'}]})},
    });
    expect(screen.getByText(/提示词.*生成.*128/)).toBeInTheDocument();
    expect(screen.getByText(/提交训练实验/)).toBeDisabled();
    fireEvent.change(screen.getAllByLabelText(/基础模型 \/ 检查点/)[3], {target:{value:'ver:ver-m-1'}});
    expect(screen.getByText(/提交训练实验/)).toBeEnabled();
  });

  test('does not silently submit a text-only mapping to a dependent instruction stage', async () => {
    const {source} = await openPipeline();
    fireEvent.change(source,{target:{value:'ver:ver-raw-1'}});
    fireEvent.click(screen.getByText('纯文本 (text)'));
    fireEvent.click(screen.getByText(/提交训练实验/));
    expect(await screen.findByRole('alert')).toHaveTextContent(/指令微调.*prompt.*completion/);
  });

  test('enforces the combined GRPO budget in single-task mode, including the effective batch size', async () => {
    mockLauncherFetch();
    renderWithProviders(<TaskLauncher isAdmin={false} preset={{stage:'grpo'}} onClose={vi.fn()}
      onTaskCreated={vi.fn()} onPipelineCreated={vi.fn()} />);
    const prompt = await screen.findByLabelText('最大提示词长度');
    const submit = screen.getByText('提交GRPO 对齐任务');
    fireEvent.change(prompt, {target:{value:'240'}});
    expect(submit).toBeDisabled();
    expect(screen.getByText(/提示词.*生成.*256/)).toBeInTheDocument();
    fireEvent.change(prompt, {target:{value:'224'}});
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(screen.getByText('高级 JSON'));
    fireEvent.change(screen.getByLabelText('原始配置 JSON'), {target:{value:JSON.stringify({
      batch_size:4, gradient_accumulation:2, num_generations:4, rewards:[{type:'unique_characters'}],
    })}});
    expect(submit).toBeDisabled();
    expect(screen.getByText(/批大小.*累积.*4/)).toBeInTheDocument();
  });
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
