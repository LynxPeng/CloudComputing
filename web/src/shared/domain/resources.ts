import { estimateGptParameters } from './stages';
import type { ContainerResources, Stage, StageCapacity } from './types';

type Config = Record<string, unknown>;
export type ResourceFields = { cpu: string; memory: string; disk: string };
export type ResourceDrafts = Partial<Record<Stage, ResourceFields>>;
type Workload = {
  config: Config;
  model?: Config;
  dataset?: Config;
  baseline?: Config;
  upstreamModel?: Config;
};

export function draftConfig(config: Config, rawJson: string, jsonMode: boolean): Config {
  if (!jsonMode) return config;
  try {
    const parsed = JSON.parse(rawJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    /* The editor handles JSON errors on submit. */
  }
  return {};
}

const mib = 1024 ** 2;
const positive = (v: unknown, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback);

// Starting estimates for host resources. Checkpoints and model exports live on the shared volume.
function estimate(stage: Stage, { config, model, dataset, baseline, upstreamModel }: Workload) {
  const prepare = stage === 'prepare-model';
  const grpo = stage === 'grpo';
  const rows = Object.values((dataset?.counts ?? {}) as Config).reduce<number>((n, v) => n + positive(v), 0);
  const dataMiB = positive(dataset?.bytes) / mib;
  const dataLoad = Math.max(dataMiB * 6, rows / 256);
  const dataHint = rows ? `约 ${rows.toLocaleString()} 行数据` : dataMiB ? `约 ${Math.ceil(dataMiB)} MiB 数据` : '';
  if (stage === 'import-model') {
    return { cpu: 1, memory: 3, disk: 2, reason: '仓库大小未知，按模型下载和加载检查估算' };
  }
  if (stage === 'import-dataset') {
    const splits = Math.max(1, Object.keys(config.splits ?? {}).length);
    const count = splits * positive(config.max_rows_per_split, 10000);
    return {
      cpu: count > 100000 ? 2 : 1,
      memory: 2 + Math.floor(count / 500000),
      disk: 1 + Math.ceil(count / 250000),
      reason: `按 ${splits} 个分集、最多 ${count.toLocaleString()} 行估算`,
    };
  }
  if (stage === 'prepare-data') {
    return {
      cpu: dataMiB >= 8 ? 2 : 1,
      memory: Math.ceil((896 + dataLoad) / 512) / 2,
      disk: 1,
      reason: dataHint ? `按${dataHint}的清洗与划分估算` : '按数据清洗与划分估算，尚无文件大小',
    };
  }
  const architecture = prepare ? config : upstreamModel;
  const params = positive(model?.parameters) || (architecture ? estimateGptParameters(architecture) : 0);
  const modelMiB = positive(model?.bytes) / mib;
  const batch = positive(config.batch_size, grpo ? 2 : 1);
  const sequence = grpo
    ? positive(config.max_prompt_length, 224) + positive(config.max_completion_length, 32)
    : config.metric === 'exact_match'
      ? positive(config.max_new_tokens, 16)
      : positive(config.sequence_length, 128);
  const generations = grpo ? positive(config.num_generations, 2) : 1;
  const tokens = Math.max(batch, generations) * sequence;
  const workers = positive(config.dataloader_num_workers);
  const evaluate = stage === 'evaluate';
  const modelCost = params
    ? (params * (prepare ? 4 : evaluate ? 6 : grpo ? 24 : 20)) / mib
    : modelMiB
      ? modelMiB * (evaluate ? 2 : 6)
      : 320;
  const extra = baseline
    ? (positive(baseline.parameters) * 6) / mib || (positive(baseline.bytes) / mib) * 2 || 320
    : 0;
  const memoryMiB =
    (prepare ? 1024 : grpo ? 2304 : 1536) + modelCost + extra + dataLoad + workers * 256 + tokens * (grpo ? 0.75 : 0.5);
  const modelHint = params
    ? `模型约 ${+(params / 1e6).toFixed(2)}M 参数`
    : modelMiB
      ? `模型包约 ${Math.ceil(modelMiB)} MiB`
      : '模型规模未知';
  const factors = [
    modelHint,
    dataHint,
    !prepare && !evaluate && `批量 ${batch}`,
    `${config.metric === 'exact_match' ? '生成' : '序列'}长度 ${sequence}`,
    grpo && `每组 ${generations} 条生成`,
    baseline && '含基线评估',
    workers && `${workers} 个加载进程`,
  ];
  return {
    cpu: Math.max(1 + workers, grpo || tokens >= 512 || modelCost > 512 || dataLoad > 256 ? 2 : 1),
    memory: Math.ceil(memoryMiB / 512) / 2,
    disk: (prepare || evaluate ? 1 : 2) + Math.floor(dataLoad / 1024) + Math.floor(workers / 2),
    reason: factors.filter(Boolean).join('，'),
  };
}

export function parseResources(fields: ResourceFields): ContainerResources | null {
  const cpu = Number(fields.cpu);
  const memory = Number(fields.memory);
  const disk = Number(fields.disk);
  if (!Number.isInteger(cpu) || ![cpu, memory, disk].every((n) => Number.isFinite(n) && n > 0)) return null;
  const values = { cpu_cores: cpu, memory_mib: Math.ceil(memory * 1024), disk_mib: Math.ceil(disk * 1024) };
  return Object.values(values).some((n) => n > 2 ** 31 - 1) ? null : values;
}

function fits(value: ContainerResources, cap: ContainerResources) {
  return value.cpu_cores <= cap.cpu_cores && value.memory_mib <= cap.memory_mib && value.disk_mib <= cap.disk_mib;
}

export function resourcePlan(
  stage: Stage,
  capacity: StageCapacity | undefined,
  workload: Workload,
  draft?: ResourceFields,
) {
  const recommended = estimate(stage, workload);
  const limits = capacity?.capacities;
  const nodes = workload.config.workers === 2 ? 2 : 1;
  let estimateTooLarge = false;
  if (limits?.length) {
    const suitable = limits.filter(
      (c) => c.memory_mib >= recommended.memory * 1024 && c.disk_mib >= recommended.disk * 1024,
    );
    const cores = suitable.map((c) => c.cpu_cores).sort((a, b) => b - a);
    if (cores.length >= nodes) recommended.cpu = Math.min(recommended.cpu, cores[nodes - 1]);
    else estimateTooLarge = true;
  }
  const fields = draft ?? {
    cpu: String(recommended.cpu),
    memory: String(recommended.memory),
    disk: String(recommended.disk),
  };
  const values = parseResources(fields);
  let error = '';
  if (!capacity || limits?.length === 0) error = '当前阶段没有可用的计算节点。';
  else if (!values) error = 'CPU 必须为正整数，内存和临时磁盘必须大于 0 且在有效范围内。';
  else if (nodes === 2 && limits && limits.filter((c) => fits(values, c)).length < nodes)
    error = '双机训练需要两个节点各自满足所选的 CPU、内存和临时磁盘要求。';
  else if (limits && !limits.some((c) => fits(values, c))) error = '所选资源超过单个节点容量，请调低配置。';
  return { fields, recommended, estimateTooLarge, edited: !!draft, capacity, error, resources: error ? null : values };
}

export type ResourcePlan = ReturnType<typeof resourcePlan>;
