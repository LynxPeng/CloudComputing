import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test, vi } from 'vitest';
import { TaskLauncher } from '@/features/launcher';
import { combinations } from '@/features/launcher/ui/ParameterGrid';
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
    metadata: { parameters: 1000000, objective:'causal_lm' },
    created_at: '2026-12-20T00:00:00Z',
  },
  {
    id:'ver-m-mlm', asset_id:'asset-m-mlm', name:'my-masked-bert', kind:'model', version:1,
    format:'model',source_run_id:null,source_attempt:null,step:null,
    metadata:{parameters:10000, objective:'masked_lm'},
    created_at: '2026-12-20T00:00:00Z',
  },
];

const rates = {cpu: 75, memory: 12, disk: 2, gpu: 500};
function mockLauncherFetch(billing = true) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/api/billing?limit=1')) return billing ? jsonResponse({policy:{rates}}) : jsonResponse({}, 503);
    if (url.endsWith('/api/examples')) return jsonResponse([{
      kind:'dataset', id:'gsm8k', name:'GSM8K', description:'数学问答', revision:'rev',
      metadata:{fields:['question','answer','prompt','completion'], counts:{train:5,test:4,validation:0},
        source:{license:'MIT'}, import_config:{repo_id:'openai/gsm8k',revision:'a'.repeat(40),subset:'main',
          fields:{question:'question',answer:'answer'},splits:{train:'train',test:'test'},max_rows_per_split:10000}},
    }]);
    if (url.endsWith('/api/container-capacity')) return jsonResponse({...mockCapacities,
      sft:{gpu_resource:null, capacities:[...mockCapacities.sft.capacities, ...mockCapacities.sft.capacities]}});
    if (url.endsWith('/api/gallery')) return jsonResponse({
      storage:'hdfs', architectures:[{name:'BERT', id:'bert', engine:'bert', version:2, n_positions:256,
        n_layer:3,n_embd:64,n_head:2,vocab_size:512,family:'BertLMHeadModel', description:'因果解码'},
      {name:'BERT 双向', id:'bert_mlm', engine:'bert_mlm', version:1, n_positions:256,
        n_layer:2,n_embd:64,n_head:2,vocab_size:512,family:'BertForMaskedLM', description:'掩码训练'},
      {name:'nanoGPT', id:'gpt2', engine:'gpt2', version:1, n_positions:256,
        n_layer:2,n_embd:128,n_head:4,vocab_size:2048,family:'GPT-2', description:'因果语言模型'}],
      sources:[{name:'raw', id:'addition', revision:'abc', metadata:{rows:2, fields:['text'],
        source:{}, preview:[{text:'hello'},{text:'world'}]}}],
    });
    if (url.endsWith('/api/gallery/addition/use?revision=abc')) return jsonResponse({id:'ver-raw-1'});
    if (url.includes('/api/assets?')) return jsonResponse([]);
    if (url.includes('/api/experiments?')) return jsonResponse([
      {id:'q', name:'搜索', started_at:null, revision:2},
      {id:'started', name:'已运行', started_at:'2026-12-20'},
    ]);
    if (url.endsWith('/api/experiments/q')) return jsonResponse({id:'q',name:'搜索', tasks:[
      {id:'base', position:0, stage:'pretrain', status:'draft', config:{}, input_tasks:{},
        virtual_output:{format:'model',objective:'causal_lm'}},
      {id:'masked', position:1, stage:'pretrain', status:'draft', config:{}, input_tasks:{},
        virtual_output:{format:'model',objective:'masked_lm'}},
      {id:'later', position:3, stage:'sft', status:'draft', config:{}, input_tasks:{model:'edit'},
        virtual_output:{format:'model',objective:'causal_lm'}},
    ]});
    if (url.endsWith('/api/experiments/q/batch')) return jsonResponse({tasks:[{id:'first'}]},202);
    if (url.endsWith('/api/experiments/q/tasks/edit?revision=2')) return jsonResponse({id:'edit'});
    if (url.includes('/api/asset-versions?')) return jsonResponse(mockVersions);
    if (url.endsWith('/api/training/config-schema/grpo')) return jsonResponse(mockSchema);
    if (url.endsWith('/api/training/config-schema/pretrain')) return jsonResponse({
      ...mockSchema, schema:{properties:{steps:mockSchema.schema.properties.steps,
        objective:{type:'string', enum:['auto','causal_lm','masked_lm']}, mlm_probability:{type:'number'}}},
    });
    if (url.endsWith('/api/training/config-schema/sft')) return jsonResponse({
      ...mockSchema, schema: { properties: { steps: mockSchema.schema.properties.steps,
        batch_size: mockSchema.schema.properties.batch_size, training_method: { type:'string', enum:['full','lora','qlora'] },
        workers: {type:'integer',minimum:1,maximum:2,default:1},
        bf16:{type:'boolean',default:false},fp16:{type:'boolean',default:false},
        gradient_checkpointing:{type:'boolean',default:false},
        lora_rank: { type:'integer', minimum:1 }, lora_targets: { type:'array' } } },
    });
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

function choose(control: HTMLElement, optionName: string | RegExp) {
  fireEvent.click(control);
  const option = screen.getByRole('option', { name: optionName });
  fireEvent.mouseDown(option);
}

describe('TaskLauncher & Composer interaction', () => {
  test('rejects duplicates, invalid values and oversized products before submitting a grid', () => {
    expect(combinations([{key:'learning_rate',values:'1e-4,0.0001'}]).error).toContain('重复');
    for (const values of ['0','1.1','-5','1e400','nan','']) {
      expect(combinations([{key:'learning_rate',values}]).rows).toHaveLength(0);
    }
    expect(combinations([{key:'batch_size',values:'2.5'}]).rows).toHaveLength(0);
    const seed = {key:'seed' as const,values:'0,1,2,3,4,5,6,7'};
    expect(combinations([seed,{key:'batch_size',values:'1,2,3,4'}]).rows).toHaveLength(32);
    expect(combinations([seed,{key:'batch_size',values:'1,2,3,4,5'}]).error).toContain('32');
  });

  test('queues a Cartesian grid with a compatible virtual model and independent resource requests', async () => {
    const fetchMock = mockLauncherFetch();
    const created = vi.fn();
    renderWithProviders(<TaskLauncher isAdmin={false} onClose={vi.fn()} onTaskCreated={created}
      onPipelineCreated={vi.fn()} preset={{stage:'sft', experimentId:'q',
        inputTasks:{model:'base'}, inputs:{dataset:'ver-ds-1'}}} />);
    const modelCombo = await screen.findByLabelText(/基础模型 \/ 检查点/);
    await waitFor(() => expect(modelCombo).toHaveTextContent(/#1 · 预训练/));
    fireEvent.click(modelCombo);
    expect(screen.getByRole('option', {name:/#1 · 预训练/})).toBeInTheDocument();
    expect(screen.queryByRole('option', {name:/#2 · 预训练|已运行/})).toBeNull();
    fireEvent.click(modelCombo);
    fireEvent.click(screen.getByText('添加搜索参数'));
    fireEvent.change(screen.getByLabelText('学习率候选值'), {target:{value:'1e-4，2e-4'}});
    fireEvent.click(screen.getByText('添加搜索参数'));
    fireEvent.change(screen.getByLabelText('批大小候选值'), {target:{value:'1, 2'}});
    expect(within(screen.getByRole('table',{name:'参数组合预览'})).getAllByRole('row')).toHaveLength(5);
    fireEvent.click(screen.getByText('加入队列（4 个任务）'));
    await waitFor(() => expect(created).toHaveBeenCalledWith('first','q'));
    const request = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/q/batch'));
    const {tasks} = JSON.parse(String(request?.[1]?.body));
    expect(tasks.map((t: {config:Record<string,number>}) => [t.config.learning_rate, t.config.batch_size]))
      .toEqual([[.0001,1],[.0001,2],[.0002,1],[.0002,2]]);
    expect(tasks).toEqual(Array(4).fill(expect.objectContaining({
      inputs:{model:{task_id:'base'}, dataset:'ver-ds-1'}, resources:expect.objectContaining({cpu_cores:expect.any(Number)}),
    })));
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/start'))).toBe(false);
  });

  test('edits only the selected draft, retains its container and excludes dependent inputs', async () => {
    const fetchMock = mockLauncherFetch();
    const created = vi.fn();
    renderWithProviders(<TaskLauncher isAdmin={false} onClose={vi.fn()} onTaskCreated={created}
      onPipelineCreated={vi.fn()} preset={{stage:'sft', experimentId:'q',editTaskId:'edit',queueRevision:2,
        resources:{cpu_cores:3,memory_mib:2560,disk_mib:2048}, inputTasks:{model:'base'},inputs:{dataset:'ver-ds-1'}}} />);
    const modelCombo = await screen.findByLabelText(/基础模型 \/ 检查点/);
    await waitFor(() => expect(modelCombo).toHaveTextContent(/#1 · 预训练/));
    fireEvent.click(modelCombo);
    expect(screen.getByRole('option', {name:/#1 · 预训练/})).toBeInTheDocument();
    expect(screen.queryByRole('option', {name:/#4 ·/})).toBeNull();
    fireEvent.click(modelCombo);
    expect(screen.queryByText('添加搜索参数')).toBeNull();
    fireEvent.click(screen.getByText('保存修改'));
    await waitFor(() => expect(created).toHaveBeenCalledWith('edit','q'));
    const request = fetchMock.mock.calls.find(([,opts]) => opts?.method === 'PUT');
    expect(JSON.parse(String(request?.[1]?.body)).resources).toEqual({cpu_cores:3,memory_mib:2560,disk_mib:2048});
  });

  test('shows the actual tenant rate for precision edits, keyboard sliders and both workers', async () => {
    const fetchMock = mockLauncherFetch();
    renderWithProviders(<TaskLauncher isAdmin={false} onClose={vi.fn()} onTaskCreated={vi.fn()} onPipelineCreated={vi.fn()} />);
    const cpu = await screen.findByRole('slider', {name:'CPU（核）滑动调节'});
    const profile = within(screen.getByRole('group', {name:/指令微调容器配置/}));
    fireEvent.change(profile.getByLabelText('内存（GiB）'),{target:{value:'2.5'}});
    fireEvent.change(profile.getByLabelText('临时磁盘（GiB）'),{target:{value:'1'}});
    fireEvent.keyDown(cpu, { key:'ArrowRight', keyCode:39 });
    expect(profile.getByLabelText('CPU（核）')).toHaveValue(2);
    expect(await profile.findByText('182 积分/小时')).toBeVisible();
    fireEvent.click(screen.getByRole('radio',{name:'双机 DDP'}));
    expect(profile.getByText('364 积分/小时')).toBeVisible();
    expect(profile.getByText(/推荐配置合计 206 积分\/小时/)).toBeVisible();
    expect(screen.getByText('双机合计')).toBeVisible();
    fireEvent.change(profile.getByLabelText('CPU（核）'),{target:{value:'5'}});
    expect(screen.queryByText('364 积分/小时')).toBeNull();
    expect(screen.getByText('提交指令微调任务')).toBeDisabled();
    fireEvent.click(screen.getByText('使用推荐值'));
    expect(profile.getByLabelText('CPU（核）')).toHaveValue(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/billing'))).toHaveLength(1);
  });

  test('keeps billing failures distinct from a free configuration and allows retry', async () => {
    const fetchMock = mockLauncherFetch(false);
    renderWithProviders(<TaskLauncher isAdmin={false} onClose={vi.fn()} onTaskCreated={vi.fn()} onPipelineCreated={vi.fn()} />);
    expect(await screen.findByText('重新读取费率')).toBeEnabled();
    expect(screen.queryByText('0 积分/小时')).toBeNull();
    expect(screen.getByText('提交指令微调任务')).toBeEnabled();
    fetchMock.mockResolvedValueOnce(jsonResponse({policy:{rates:{cpu:0, memory:0, disk:0, gpu:0}}}));
    fireEvent.click(screen.getByText('重新读取费率'));
    expect((await screen.findAllByText('0 积分/小时')).length).toBeGreaterThan(0);
    expect(screen.queryByText('重新读取费率')).not.toBeInTheDocument();
  });

  test('syncs split controls and switches with JSON, and refuses an empty train split', async () => {
    const fetchMock = mockLauncherFetch();
    renderWithProviders(<TaskLauncher isAdmin={false} onClose={vi.fn()} onTaskCreated={vi.fn()}
      onPipelineCreated={vi.fn()} preset={{stage:'prepare-data',inputs:{source:'ver-raw-1'}}} />);
    await screen.findByText('tiny-raw-corpus · v1', {exact:false});
    fireEvent.click(screen.getByRole('radio',{name:'新建实验队列并加入'}));
    expect(screen.getByLabelText('新实验队列名称')).toBeRequired();
    fireEvent.click(screen.getByRole('radio',{name:'独立任务'}));
    fireEvent.change(screen.getByLabelText('验证集比例'), {target:{value:'0.2'}});
    expect(screen.getByText('训练集 70%')).toBeVisible();
    fireEvent.click(screen.getByRole('switch',{name:'划分前打乱'}));
    fireEvent.click(screen.getByText('高级 JSON'));
    expect(JSON.parse(screen.getByLabelText<HTMLTextAreaElement>('原始配置 JSON').value))
      .toMatchObject({validation_fraction:0.2,shuffle:false});
    fireEvent.click(screen.getByText('可视化表单'));
    fireEvent.change(screen.getByLabelText('测试集比例'),{target:{value:'0.8'}});
    expect(screen.getByText(/请为训练集留出数据/)).toBeVisible();
    fireEvent.click(screen.getByText('提交数据准备任务'));
    expect(fetchMock.mock.calls.some(([,opts]) => opts?.method === 'POST')).toBe(false);
  });

  test('keeps the width slider on multiples of the selected head count, with exact entry validation', async () => {
    mockLauncherFetch();
    renderWithProviders(<TaskLauncher isAdmin={false} onClose={vi.fn()} onTaskCreated={vi.fn()}
      onPipelineCreated={vi.fn()} preset={{stage:'prepare-model'}} />);
    const width = await screen.findByLabelText('隐藏维度 (n_embd)');
    fireEvent.change(width,{target:{value:'385'}});
    expect(width).toBeInvalid();
    expect(screen.getByText(/请调整为 6 的倍数/)).toBeVisible();
    fireEvent.keyDown(screen.getByRole('slider',{name:/隐藏维度/}),{key:'ArrowRight',keyCode:39});
    expect(width).toBeValid();
    expect(width).toHaveValue(390);
  });
  test('opens a pinned Hub task draft from the data gallery', async () => {
    const fetchMock = mockLauncherFetch();
    const launch = vi.fn();
    renderWithProviders(<Gallery models={false} onLaunch={launch} />);
    fireEvent.click(await screen.findByRole('button',{name:'导入 GSM8K'}));
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({stage:'import-dataset',config:expect.objectContaining({
      repo_id:'openai/gsm8k',revision:'a'.repeat(40),splits:{train:'train',test:'test'},
    })}));
    expect(fetchMock.mock.calls.some(([,opt]) => opt?.method === 'POST')).toBe(false);
  });
  async function openPipeline() {
    const fetchMock = mockLauncherFetch();
    renderWithProviders(<TaskLauncher isAdmin={false} onClose={vi.fn()}
      onTaskCreated={vi.fn()} onPipelineCreated={vi.fn()} />);
    fireEvent.click(screen.getByText('七阶段模板'));
    const source = await screen.findByLabelText(/原始数据集/);
    fireEvent.click(source);
    const opt = await screen.findByRole('option', { name: /tiny-raw-corpus/ });
    fireEvent.mouseDown(opt);
    fireEvent.change(screen.getByLabelText('实验名称'), {target:{value:'Seven stages'}});
    fireEvent.click(screen.getByText('全部七阶段'));
    await screen.findByLabelText('最大提示词长度');
    return { source, fetchMock };
  }

  test('the seven-stage template entry opens all stages without another preset click', async () => {
    mockLauncherFetch();
    renderWithProviders(<TaskLauncher isAdmin={false} preset={{mode:'pipeline'}} onClose={vi.fn()}
      onTaskCreated={vi.fn()} onPipelineCreated={vi.fn()} />);
    await screen.findByLabelText(/原始数据集/);
    expect(screen.getByText('保存草稿队列（共 7 个任务）')).toBeInTheDocument();
  });

  test('review reflects the resolved stage dependencies, dataset override, baseline and edited training steps', async () => {
    await openPipeline();
    choose(screen.getByLabelText(/对比基线模型/), /阶段 #3/);
    choose(screen.getAllByLabelText(/训练\/评估数据集/).at(-1)!, /tiny-sft-data/);
    fireEvent.change(screen.getAllByLabelText('训练总步数')[0], {target:{value:'37'}});
    const rows = within(screen.getByRole('table', {name:'流水线核对'})).getAllByRole('row');
    expect(rows).toHaveLength(8);
    expect(rows[1]).toHaveTextContent('tiny-raw-corpus');
    expect(rows[1]).toHaveTextContent('89 积分/小时');
    fireEvent.change(screen.getAllByLabelText('CPU（核）')[0],{target:{value:'2'}});
    expect(rows[1]).toHaveTextContent('164 积分/小时');
    expect(rows[2]).toHaveTextContent('GPT-2');
    expect(rows[3]).toHaveTextContent('37 步');
    expect(rows[7]).toHaveTextContent('tiny-sft-data');
    expect(rows[7]).toHaveTextContent(/GRPO 对齐.*基线.*预训练/);
    expect(within(rows[7]).getByRole('button')).toBeEnabled();
  });

  test('exact match evaluates the same plain prompts used for training without stale perplexity settings', async () => {
    const { fetchMock } = await openPipeline();
    fireEvent.click(screen.getByText('保留全部字段'));
    choose(screen.getByLabelText('评估指标'), /精确匹配/);
    fireEvent.change(screen.getByLabelText('评估提示模板'), {target:{value:'{prompt}'}});
    fireEvent.change(screen.getByLabelText('参考答案字段'), {target:{value:'target'}});
    fireEvent.change(screen.getByLabelText('最大生成 Token 数'), {target:{value:'4'}});
    fireEvent.click(screen.getByText(/保存草稿队列/));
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
    choose(screen.getByLabelText('评估指标'), /精确匹配/);
    fireEvent.change(screen.getByLabelText('评估提示模板'), {target:{value:'{prompt} {prompt}'}});
    fireEvent.click(screen.getByText(/保存草稿队列/));
    expect(await screen.findByRole('alert')).toHaveTextContent(/评估与交付.*\{prompt\}/);
  });

  test('switches text metrics in a pipeline without retaining irrelevant fields', async () => {
    const { fetchMock } = await openPipeline();
    fireEvent.click(screen.getByText('保留全部字段'));
    const metric = screen.getByLabelText('评估指标');
    fireEvent.click(metric);
    expect(screen.queryByRole('option',{name:/Python 评测/})).toBeNull();
    fireEvent.mouseDown(screen.getByRole('option', { name: /F1/ }));
    choose(screen.getByLabelText('F1 平均方式'), /宏平均/);
    choose(metric, /BLEU/);
    fireEvent.change(screen.getByLabelText('最高 n-gram 阶数'), {target:{value:'2'}});
    fireEvent.change(screen.getByLabelText('最多评估样本数'), {target:{value:'7'}});
    fireEvent.click(screen.getByText(/保存草稿队列/));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/api/experiments'));
      expect(JSON.parse(String(call![1]?.body)).tasks[6].config).toEqual({
        split:'test', metric:'bleu', bleu_order:2, max_samples:7,
      });
    });
  });

  test('uses the labeled validation split for C-Eval and clears generation options', async () => {
    await openPipeline();
    fireEvent.click(screen.getByText('保留全部字段'));
    const metric = screen.getByLabelText('评估指标');
    choose(metric, /GSM8K/);
    fireEvent.change(screen.getByLabelText('最大生成 Token 数'), {target:{value:'64'}});
    choose(metric, /C-Eval/);
    expect(screen.getByRole('radio',{name:'验证集'})).toBeChecked();
    expect(screen.getByLabelText('示例题数')).toBeVisible();
    expect(screen.queryByLabelText('最大生成 Token 数')).toBeNull();
    fireEvent.click(screen.getByText(/保存草稿队列/));
    expect(await screen.findByRole('alert')).toHaveTextContent(/question.*answer/);
  });

  test('expanding a draft preserves the chosen source and leaves optional baseline unset', async () => {
    const { source, fetchMock } = await openPipeline();
    expect(source).toHaveAttribute('data-value', 'ver:ver-raw-1');
    expect(screen.getByLabelText(/对比基线模型/)).toHaveAttribute('data-value', '');
    fireEvent.click(screen.getByText('保留全部字段'));
    fireEvent.click(screen.getByText(/保存草稿队列/));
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
    choose(baseline, /阶段 #4/);
    choose(evaluationData, /tiny-sft-data/);
    fireEvent.click(screen.getByRole('checkbox',{name:/分词与模型/}));
    expect(baseline).toHaveAttribute('data-value', 'step:2');
    expect(evaluationData).toHaveAttribute('data-value', 'ver:ver-ds-1');
    fireEvent.click(screen.getByRole('checkbox',{name:/继续预训练/}));
    expect(baseline).toHaveAttribute('data-value', '');
  });

  test('keeps GRPO defaults within the deployment budget and blocks excessive combined lengths', async () => {
    await openPipeline();
    const prompt = screen.getByLabelText<HTMLInputElement>('最大提示词长度');
    const completion = screen.getByLabelText<HTMLInputElement>('最大生成长度');
    expect(prompt.valueAsNumber + completion.valueAsNumber).toBeLessThanOrEqual(256);
    fireEvent.change(prompt, {target:{value:'256'}});
    expect(screen.getByText(/提示词.*生成.*256/)).toBeInTheDocument();
    expect(within(screen.getByRole('table', {name:'流水线核对'})).getByText('请检查生成参数')).toBeVisible();
    expect(screen.getByText(/保存草稿队列/)).toBeDisabled();
    fireEvent.change(prompt, {target:{value:'64'}});
    expect(screen.getByText(/保存草稿队列/)).toBeEnabled();
  });

  test('validates the selected upstream context in advanced mode without constraining unrelated models', async () => {
    await openPipeline();
    fireEvent.change(screen.getByLabelText('上下文长度'), {target:{value:'128'}});
    fireEvent.click(screen.getAllByText('高级 JSON')[5]);
    fireEvent.change(screen.getByLabelText('原始 JSON 配置'), {
      target:{value:JSON.stringify({max_prompt_length:120,max_completion_length:16,rewards:[{type:'unique_characters'}]})},
    });
    expect(screen.getByText(/提示词.*生成.*128/)).toBeInTheDocument();
    expect(screen.getByText(/保存草稿队列/)).toBeDisabled();
    choose(screen.getAllByLabelText(/基础模型 \/ 检查点/)[3], /tiny-gpt2/);
    expect(screen.getByText(/保存草稿队列/)).toBeEnabled();
  });

  test('does not silently submit a text-only mapping to a dependent instruction stage', async () => {
    const {source} = await openPipeline();
    expect(source).toHaveAttribute('data-value', 'ver:ver-raw-1');
    fireEvent.click(screen.getByText('纯文本 (text)'));
    fireEvent.click(screen.getByText(/保存草稿队列/));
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
    const submit = await screen.findByText(/保存草稿队列（共 3 个任务）/);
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

  test('uses masked LM settings on the bidirectional BERT recipe only', async () => {
    const fetchMock = mockLauncherFetch();
    const launch = vi.fn();
    const view = renderWithProviders(<Gallery models onLaunch={launch} />);
    fireEvent.click(await screen.findByText('BERT 双向'));
    fireEvent.click(screen.getByText('配置训练'));
    await waitFor(() => expect(launch).toHaveBeenCalled());
    view.unmount();
    renderWithProviders(<TaskLauncher isAdmin={false} preset={launch.mock.calls[0][0]} onClose={vi.fn()}
      onTaskCreated={vi.fn()} onPipelineCreated={vi.fn()} />);
    expect(await screen.findByRole('radio',{name:'掩码 MLM'})).toBeChecked();
    fireEvent.change(screen.getByLabelText('掩码比例'),{target:{value:'0.3'}});
    const submit = screen.getByText(/保存草稿队列（共 3 个任务）/);
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/api/experiments'));
      expect(JSON.parse(String(call![1]?.body)).tasks[2].config).toMatchObject({objective:'masked_lm',mlm_probability:.3});
    });
  });

  test('shows compatible owned models for both evaluated and baseline inputs', async () => {
    mockLauncherFetch();
    renderWithProviders(<TaskLauncher isAdmin={false} preset={{stage:'evaluate'}} onClose={vi.fn()}
      onTaskCreated={vi.fn()} onPipelineCreated={vi.fn()} />);
    const metric = await screen.findByLabelText('评估指标');
    const modelInput = screen.getByLabelText(/基础模型 \/ 检查点/);
    const baselineInput = screen.getByLabelText(/对比基线模型/);
    fireEvent.click(modelInput);
    await screen.findByRole('option', { name: /tiny-gpt2/ });
    expect(screen.queryByRole('option',{name:/my-masked-bert/})).toBeNull();
    fireEvent.click(modelInput);
    fireEvent.click(baselineInput);
    expect(screen.getByRole('option',{name:/tiny-gpt2/})).toBeInTheDocument();
    expect(screen.queryByRole('option',{name:/my-masked-bert/})).toBeNull();
    fireEvent.click(baselineInput);
    choose(metric, /掩码/);
    for (const input of [modelInput, baselineInput]) {
      fireEvent.click(input);
      expect(screen.getByRole('option',{name:/my-masked-bert/})).toBeInTheDocument();
      expect(screen.queryByRole('option',{name:/tiny-gpt2/})).toBeNull();
      fireEvent.click(input);
    }
    choose(metric, /GSM8K/);
    const datasetInput = screen.getByLabelText(/训练\/评估数据集/);
    fireEvent.click(datasetInput);
    expect(screen.getByRole('option',{name:'GSM8K'})).toBeVisible();
    fireEvent.click(datasetInput);
    fireEvent.click(modelInput);
    expect(screen.queryByRole('option',{name:/my-masked-bert/})).toBeNull();
    fireEvent.click(modelInput);
  });

  test('rejects incompatible objectives before starting a training queue', async () => {
    const {fetchMock} = await openPipeline();
    fireEvent.click(screen.getByText('保留全部字段'));
    choose(screen.getByLabelText('评估指标'), /掩码/);
    fireEvent.click(screen.getByText(/保存草稿队列/));
    expect(await screen.findByRole('alert')).toHaveTextContent(/评估与交付.*双向/);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/api/experiments'))).toBe(false);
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

    fireEvent.click(datasetSelect);
    fireEvent.mouseDown(await screen.findByRole('option', { name: /tiny-sft-data/ }));
    choose(modelSelect, /tiny-gpt2/);
    const method = within(await screen.findByRole('radiogroup',{name:'训练方式'}));
    expect(screen.queryByLabelText('LoRA 秩')).not.toBeInTheDocument();
    await user.click(method.getByText('LoRA'));
    fireEvent.change(screen.getByLabelText('LoRA 秩'), {target:{value:'4'}});
    await user.click(method.getByText('全量训练'));
    await user.click(method.getByText('QLoRA'));
    fireEvent.click(screen.getByText('精度、验证与保存'));
    fireEvent.click(screen.getByRole('radio',{name:'FP16'}));
    fireEvent.click(screen.getByRole('radio',{name:'BF16'}));
    fireEvent.click(screen.getByRole('switch',{name:'梯度检查点'}));
    expect(screen.getByLabelText('LoRA 秩')).toHaveValue(null);
    fireEvent.change(screen.getByLabelText('LoRA 秩'), {target:{value:'2'}});
    fireEvent.change(screen.getByLabelText('目标层'), {target:{value:'q_proj, v_proj'}});
    await user.click(screen.getByRole('button', { name: '提交指令微调任务' }));

    await waitFor(() => expect(onTaskCreated).toHaveBeenCalledWith('task-created-1', null));
    const submitCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/api/tasks'));
    expect(submitCall).toBeTruthy();
    const body = JSON.parse(String(submitCall![1]?.body));
    expect(body.stage).toBe('sft');
    expect(body.config).toMatchObject({training_method:'qlora', lora_rank:2, lora_targets:['q_proj','v_proj']});
    expect(body.config).toMatchObject({bf16:true,fp16:false,gradient_checkpointing:true});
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

  test('appends a template to the current cart, mixing its internal references and an existing virtual result', async () => {
    const fetchMock = mockLauncherFetch();
    const created = vi.fn();
    renderWithProviders(<TaskLauncher isAdmin={false} onClose={vi.fn()} onTaskCreated={created}
      onPipelineCreated={vi.fn()} preset={{experimentId:'q'}}/>);
    fireEvent.click(screen.getByText('七阶段模板'));
    const input = await screen.findByLabelText(/原始数据集/);
    fireEvent.click(input);
    fireEvent.mouseDown(await screen.findByRole('option', { name: /tiny-raw-corpus/ }));
    const baseline = screen.getByLabelText(/对比基线模型/);
    expect(screen.getByLabelText('当前队列')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('当前队列')).toHaveValue('搜索');
    fireEvent.click(screen.getByText('保留全部字段'));
    fireEvent.click(baseline);
    fireEvent.mouseDown(await screen.findByRole('option', { name: /队列 #1/ }));
    fireEvent.click(screen.getByText('加入当前队列（7 个任务）'));
    await waitFor(() => expect(created).toHaveBeenCalledWith('first','q'));
    const request = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/q/batch'));
    expect(JSON.parse(String(request?.[1]?.body)).tasks[6].inputs)
      .toMatchObject({model:{task_index:5},baseline:{task_id:'base'}});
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

    await user.click(screen.getByRole('button', { name: '七阶段模板' }));
    expect(screen.getByRole('heading', { name: '七阶段队列模板' })).toBeInTheDocument();

    await user.type(await screen.findByLabelText('实验名称'), 'My E2E Pipeline');
    const sourceSelect = await screen.findByLabelText(/原始数据集/);
    fireEvent.click(sourceSelect);
    fireEvent.mouseDown(await screen.findByRole('option', { name: /tiny-raw-corpus/ }));
    await user.click(screen.getByText('保留全部字段'));

    const submitBtn = screen.getByRole('button', { name: /保存草稿队列/ });
    await waitFor(() => expect(submitBtn).toBeEnabled());
    await user.click(submitBtn);

    await waitFor(() =>
      expect(onPipelineCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'exp-created-1', name: 'My E2E Pipeline' })),
    );
    const submitCall = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith('/api/experiments') && init?.method === 'POST');
    expect(submitCall).toBeTruthy();
    const body = JSON.parse(String(submitCall![1]?.body));
    expect(body.tasks).toHaveLength(7);
    expect(body.tasks[0]).toMatchObject({ stage: 'prepare-data', inputs: { source: 'ver-raw-1' } });
  });
});
