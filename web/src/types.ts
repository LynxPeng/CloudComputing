export const STAGES = [
  { key: 'prepare-data', label: '数据准备', short: '数据', desc: '清洗、去重与数据集划分' },
  { key: 'prepare-model', label: '分词与模型', short: '模型', desc: '训练分词器与初始化模型配置' },
  { key: 'pretrain', label: '预训练', short: '预训练', desc: '从随机权重开始因果语言建模' },
  { key: 'continue-pretrain', label: '继续预训练', short: '续训', desc: '基于已有模型进行领域增量训练' },
  { key: 'sft', label: '指令微调', short: 'SFT', desc: '指令-回答或对话模板有监督微调' },
  { key: 'grpo', label: 'GRPO 对齐', short: 'GRPO', desc: '基于组相对策略优化的强化学习' },
  { key: 'evaluate', label: '评估与交付', short: '评估', desc: '指标评测、基线对比与模型打包导出' },
] as const;

export const IMPORTS = [
  { key: 'import-model', label: '模型导入', short: '模型导入', desc: '从 Hugging Face 导入模型与分词器' },
  { key: 'import-dataset', label: '数据集导入', short: '数据集导入', desc: '从 Hugging Face 导入数据集' },
] as const;
export type Stage = (typeof IMPORTS)[number]['key'] | PipelineStage;
export type PipelineStage = (typeof STAGES)[number]['key'];

export type JobState =
  | 'waiting'
  | 'submitted'
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'canceling'
  | 'canceled'
  | 'blocked';

export type ContainerProfile = {
  id: string;
  name: string;
  cpu_request: string;
  cpu_limit: string | null;
  memory_request: string;
  memory_limit: string;
  disk_mib?: number | null;
  gpu_resource: string | null;
};

export type ContainerResources = { cpu_cores: number; memory_mib: number; disk_mib: number };
export type StageCapacity = { gpu_resource: string | null; capacities: ContainerResources[] | null };
export type CapacityCatalog = Partial<Record<Stage, StageCapacity>>;

export type Run = {
  id: string;
  stage: Stage;
  status: JobState;
  attempt: number;
  message?: string | null;
  job_uid?: string | null;
  container_profile?: ContainerProfile | null;
  result?: Record<string, unknown> | null;
  config: Record<string, unknown>;
};

export type Role = 'admin' | 'user';

export type Account = {
  id: string;
  username: string;
  email: string | null;
  role: Role;
};

export type AdminUserRow = Account & {
  created_at: string;
};

export type AssetKind = 'dataset' | 'model' | 'report';

export type AssetFormat = 'raw_dataset' | 'prepared_dataset' | 'model_config' | 'model' | 'checkpoint' | 'report';

export type AssetSlot = 'source' | 'dataset' | 'model' | 'baseline' | 'resume';

export type AssetSummary = {
  id: string;
  owner_id: string | null;
  kind: AssetKind;
  name: string;
  created_at: string;
  latest_version_id: string;
  version_count: number;
};

export type AssetVersion = {
  asset_name?: string;
  asset_kind?: AssetKind;
  source_stage?: Stage | null;
  source_total_steps?: number | null;
  can_full_resume?: boolean;
  id: string;
  asset_id: string;
  version: number;
  format: AssetFormat;
  source_run_id: string | null;
  source_attempt: number | null;
  step: number | null;
  metadata: Record<string, unknown>;
  created_at: string;
  name?: string;
  kind?: AssetKind;
};

export type AssetDetail = {
  id: string;
  owner_id: string | null;
  kind: AssetKind;
  name: string;
  created_at: string;
  versions: AssetVersion[];
};

export type VersionConsumer = {
  status?: JobState;
  experiment_name?: string | null;
  id: string;
  stage: Stage;
  experiment_id: string | null;
  slot: AssetSlot;
};

export type AssetVersionDetail = AssetVersion & {
  name: string;
  kind: AssetKind;
  producer_inputs: Record<string, AssetVersion>;
  consumers: VersionConsumer[];
};

export type TaskListItem = {
  id: string;
  experiment_id: string | null;
  position: number;
  stage: Stage;
  status: JobState;
  attempt: number;
  message?: string | null;
  created_at: string;
  updated_at?: string;
};

export type TaskDetail = Run & {
  experiment_id: string | null;
  position?: number;
  output_asset_id?: string | null;
  inputs: Record<string, AssetVersion>;
  outputs: AssetVersion[];
  input_tasks: Record<string, string>;
  created_at?: string;
  updated_at?: string;
};

export type ExperimentDetail = {
  id: string;
  name: string;
  created_at: string;
  mode?: 'workflow' | 'queue';
  tasks?: Run[];
  runs?: Run[];
};

export type LaunchPreset = {
  mode?: 'task' | 'pipeline';
  stage?: Stage;
  forkMode?: 'weights' | 'resume';
  experimentId?: string;
  inputs?: Partial<Record<'source' | 'dataset' | 'model' | 'baseline', string>>;
  resumeCheckpoint?: AssetVersion;
  outputAssetId?: string;
};

export const ASSET_KIND_LABELS: Record<AssetKind, string> = {
  dataset: '数据集',
  model: '模型与检查点',
  report: '评估报告',
};

export const ASSET_FORMAT_META: Record<
  AssetFormat,
  { label: string; tone: 'neutral' | 'active' | 'success' | 'warn' }
> = {
  raw_dataset: { label: '原始上传数据', tone: 'neutral' },
  prepared_dataset: { label: '已清洗划分数据', tone: 'success' },
  model_config: { label: '模型初始化配置', tone: 'neutral' },
  model: { label: '完整模型版本', tone: 'success' },
  checkpoint: { label: '训练检查点', tone: 'active' },
  report: { label: '评估报告', tone: 'neutral' },
};

export const SLOT_LABELS: Record<string, string> = {
  source: '原始数据集',
  dataset: '训练/评估数据集',
  model: '基础模型 / 检查点',
  baseline: '对比基线模型',
  resume: '恢复检查点',
};

export type Experiment = {
  mode?: 'workflow' | 'queue';
  id: string;
  name: string;
  created_at: string;
  runs?: Run[];
};

export type Metric = {
  step?: number;
  loss?: number;
  eval_loss?: number;
  reward?: number;
  reward_std?: number;
  kl?: number;
  grad_norm?: number;
  learning_rate?: number;
  elapsed_seconds?: number;
  train_runtime?: number;
  num_input_tokens_seen?: number;
  num_tokens?: number;
  train_tokens_per_second?: number;
  gpu_peak_allocated_bytes?: number;
  invalid_metrics?: string[];
  [key: string]: unknown;
};

export type MetricSeriesPoint = {
  step: number;
  value: number;
  timestamp: string | null;
  elapsed_seconds: number | null;
};

export type MetricSeriesGroup =
  | 'loss'
  | 'grpo'
  | 'gradient'
  | 'parameter'
  | 'optimizer'
  | 'performance'
  | 'resource'
  | 'other';

export type MetricSeriesUnit = 'bytes' | 'seconds' | 'ratio' | 'scalar';

export type MetricSeriesItem = {
  label: string;
  group: MetricSeriesGroup;
  description: string;
  unit: MetricSeriesUnit;
  count: number;
  latest: number;
  min: number;
  max: number;
  sampled: boolean;
  points: MetricSeriesPoint[];
};

export type MetricSeriesResponse = {
  attempt: number;
  x_axis: 'step';
  sampling: string;
  series: Record<string, MetricSeriesItem>;
};

export type Rollout = {
  step: number;
  prompt: string;
  completion: string;
  rewards: Record<string, number>;
  truncated: boolean;
};

export type Observations = {
  attempt?: number;
  log: string | null;
  log_truncated: boolean;
  rollouts: Rollout[];
};

export const STATUS_META: Record<
  JobState,
  { label: string; tone: 'neutral' | 'active' | 'success' | 'warn' | 'waiting' | 'danger' }
> = {
  waiting: { label: '等待依赖', tone: 'waiting' },
  submitted: { label: '已提交', tone: 'active' },
  pending: { label: '等待资源', tone: 'waiting' },
  running: { label: '运行中', tone: 'active' },
  succeeded: { label: '已完成', tone: 'success' },
  failed: { label: '运行失败', tone: 'danger' },
  canceling: { label: '正在取消', tone: 'waiting' },
  canceled: { label: '已取消', tone: 'neutral' },
  blocked: { label: '上游受阻', tone: 'danger' },
};

export const CAN_CANCEL = new Set<JobState>(['waiting', 'submitted', 'pending', 'running']);

export function stageMeta(stage: Stage) {
  return (
    [...STAGES, ...IMPORTS].find((item) => item.key === stage) ?? { key: stage, label: stage, short: stage, desc: '' }
  );
}

export function formatNumber(value: unknown, maxFractionDigits = 2): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toLocaleString('zh-CN', { maximumFractionDigits: maxFractionDigits });
}

export function formatParameters(count: number): string {
  if (!Number.isFinite(count)) return '—';
  if (count >= 1e9) return `${(count / 1e9).toFixed(2)}B`;
  if (count >= 1e6) return `${(count / 1e6).toFixed(2)}M`;
  if (count >= 1e3) return `${(count / 1e3).toFixed(1)}K`;
  return String(count);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) return `${seconds.toFixed(1)} 秒`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  if (mins < 60) return `${mins} 分 ${rem.toFixed(0)} 秒`;
  const hours = Math.floor(mins / 60);
  return `${hours} 小时 ${mins % 60} 分`;
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function shortId(id: string | null | undefined, length = 8): string {
  if (!id) return '—';
  if (id.length <= length + 5) return id;
  return `${id.slice(0, length)}…${id.slice(-4)}`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
