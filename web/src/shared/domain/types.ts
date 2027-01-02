export type PipelineStage =
  | 'prepare-data'
  | 'prepare-model'
  | 'pretrain'
  | 'continue-pretrain'
  | 'sft'
  | 'grpo'
  | 'evaluate';

type ImportStage = 'import-model' | 'import-dataset';
export type Stage = ImportStage | PipelineStage;

export type JobState =
  | 'draft'
  | 'waiting'
  | 'submitted'
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'canceling'
  | 'canceled'
  | 'blocked';

export const CAN_CANCEL = new Set<JobState>(['waiting', 'submitted', 'pending', 'running']);

export function isLiveJobState(status: JobState): boolean {
  return CAN_CANCEL.has(status) || status === 'canceling';
}

export type ContainerResources = { cpu_cores: number; memory_mib: number; disk_mib: number };
export type TaskResources = ContainerResources & { gpu_resource: string | null };
export type StageCapacity = { gpu_resource: string | null; capacities: ContainerResources[] | null };
export type CapacityCatalog = Partial<Record<Stage, StageCapacity>>;

export type Run = {
  id: string;
  stage: Stage;
  status: JobState;
  attempt: number;
  message?: string | null;
  virtual_output: { task_id: string; format: AssetFormat; version_id: string | null; objective?: string | null };
  job_uid?: string | null;
  resources: TaskResources;
  result?: Record<string, unknown> | null;
  config: Record<string, unknown>;
};

export type Role = 'admin' | 'user';

export type Account = {
  id: string;
  username: string;
  email: string;
  role: Role;
};

export type AdminUserRow = Account & {
  created_at: string;
};

export type AssetKind = 'dataset' | 'model' | 'report';
export type AssetFormat = 'raw_dataset' | 'prepared_dataset' | 'model_config' | 'model' | 'checkpoint' | 'report';
type AssetSlot = 'source' | 'dataset' | 'model' | 'baseline' | 'resume';

export type AssetSummary = {
  id: string;
  owner_id: string;
  kind: AssetKind;
  name: string;
  created_at: string;
  latest_version_id: string;
  version_count: number;
};

export type AssetVersion = {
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
  owner_id: string;
  kind: AssetKind;
  name: string;
  created_at: string;
  versions: AssetVersion[];
};

type VersionConsumer = {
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
  can_retry_resume?: boolean;
  owner_id: string;
  experiment_id: string | null;
  position: number;
  output_asset_id?: string | null;
  inputs: Record<string, AssetVersion>;
  outputs: AssetVersion[];
  input_tasks: Record<string, string>;
  created_at?: string;
  updated_at?: string;
};

export type QueueTask = Run & { position: number; layer: number; input_tasks: Record<string, string> };
export type ExperimentDetail = Experiment & { tasks: QueueTask[] };

export type Recipe = {
  engine: 'gpt2' | 'bert' | 'bert_mlm' | 'llama' | 'qwen2';
  n_layer: number; n_embd: number; n_head: number; n_positions: number; vocab_size: number;
};
export type Architecture = Recipe & { id: string; version: number; name: string; family: string; description: string };

export type LaunchPreset = {
  config?: Record<string, unknown>;
  architecture?: Architecture;
  sourceFields?: string[];
  mode?: 'task' | 'pipeline';
  stage?: Stage;
  forkMode?: 'weights' | 'resume';
  experimentId?: string;
  inputTasks?: Record<string, string>;
  editTaskId?: string;
  queueRevision?: number;
  resources?: ContainerResources;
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
  owner_id: string;
  started_at: string | null;
  max_parallelism: number;
  revision: number;
  task_count?: number;
  succeeded_count?: number;
  id: string;
  name: string;
  created_at: string;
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
  invalid_steps?: number[];
};

export type MetricSeriesResponse = {
  attempt: number;
  x_axis: 'step';
  sampling: string;
  series: Record<string, MetricSeriesItem>;
  invalid_metrics?: Record<string, number[]>;
};

type Rollout = {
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
  draft: { label: '草稿', tone: 'neutral' },
  waiting: { label: '排队中', tone: 'waiting' },
  submitted: { label: '已提交', tone: 'active' },
  pending: { label: '等待资源', tone: 'waiting' },
  running: { label: '运行中', tone: 'active' },
  succeeded: { label: '已完成', tone: 'success' },
  failed: { label: '运行失败', tone: 'danger' },
  canceling: { label: '正在取消', tone: 'waiting' },
  canceled: { label: '已取消', tone: 'neutral' },
  blocked: { label: '上游受阻', tone: 'danger' },
};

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
