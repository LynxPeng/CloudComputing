import {
  formatBytes,
  formatDuration,
  formatNumber,
  type MetricSeriesGroup,
  type MetricSeriesItem,
  type MetricSeriesPoint,
  type MetricSeriesUnit,
} from '@/shared/domain/types';

export const GROUP_ORDER: MetricSeriesGroup[] = [
  'loss',
  'grpo',
  'gradient',
  'parameter',
  'optimizer',
  'performance',
  'resource',
  'other',
];

export const GROUP_LABELS: Record<MetricSeriesGroup, string> = {
  loss: '损失',
  grpo: 'GRPO',
  gradient: '梯度',
  parameter: '参数',
  optimizer: '优化器',
  performance: '性能',
  resource: '显存',
  other: '其他',
};

type ChartLine = {
  key: string;
  label: string;
  color: string;
  unit: MetricSeriesUnit;
  series: MetricSeriesItem;
};

export type ChartCardSpec = {
  id: string;
  title: string;
  group: MetricSeriesGroup;
  description: string;
  unit: MetricSeriesUnit;
  lines: ChartLine[];
};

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

export function formatSeriesValue(value: number, unit: MetricSeriesUnit, key: string): string {
  if (!Number.isFinite(value)) return '—';
  if (unit === 'bytes') return formatBytes(value);
  if (key.endsWith('tokens_per_second')) return formatNumber(value, 2) + ' token/s';
  if (key.endsWith('steps_per_second')) return formatNumber(value, 2) + ' 步/s';
  if (key.endsWith('samples_per_second')) return formatNumber(value, 2) + ' 样本/s';
  if (unit === 'seconds') return value < 60 ? `${value.toFixed(2)}s` : formatDuration(value);
  if (unit === 'ratio') return `${(value * 100).toFixed(2)}%`;
  if (key.includes('learning_rate') || (Math.abs(value) > 0 && Math.abs(value) < 0.001)) {
    return value.toExponential(2);
  }
  if (Math.abs(value) >= 1000) return formatNumber(value, 1);
  return value.toFixed(4);
}

export function formatAxisTick(value: number, unit: MetricSeriesUnit, key: string): string {
  if (!Number.isFinite(value)) return '';
  if (unit === 'bytes') {
    if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)}G`;
    if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(0)}M`;
    return `${(value / 1024).toFixed(0)}K`;
  }
  if (unit === 'ratio') return `${(value * 100).toFixed(0)}%`;
  if (unit === 'seconds') return `${value.toFixed(1)}s`;
  if (key.includes('learning_rate') || (Math.abs(value) > 0 && Math.abs(value) < 0.001)) {
    return value.toExponential(1);
  }
  if (Math.abs(value) >= 1000) return formatNumber(value, 0);
  if (Math.abs(value) >= 10) return value.toFixed(1);
  return value.toFixed(3);
}

const generationLabels: Record<string, string> = {
  'completions/mean_length': '平均生成长度',
  'completions/min_length': '最短生成长度',
  'completions/max_length': '最长生成长度',
  'completions/clipped_ratio': '生成截断比例',
  'completions/mean_terminated_length': '正常结束的平均生成长度',
  'completions/min_terminated_length': '正常结束的最短生成长度',
  'completions/max_terminated_length': '正常结束的最长生成长度',
  'clip_ratio/low_mean': '下界裁剪比例均值',
  'clip_ratio/low_min': '下界裁剪比例最小值',
  'clip_ratio/high_mean': '上界裁剪比例均值',
  'clip_ratio/high_max': '上界裁剪比例最大值',
  'clip_ratio/region_mean': '区间外裁剪比例均值',
};

function chartLabel(key: string, item: MetricSeriesItem) {
  if (item.group !== 'grpo' || item.label !== key) return item.label;
  const reward = /^rewards\/(.+)\/(mean|std)$/.exec(key);
  if (reward) return `${reward[1]} · ${reward[2] === 'mean' ? '奖励均值' : '奖励标准差'}`;
  return generationLabels[key] ?? key;
}

function chartPriority(card: ChartCardSpec) {
  // Compact mode displays the first two cards. GRPO's batch loss can be zero
  // even with a nonzero policy gradient, so lead with the reward distribution.
  if (card.id === 'single-reward') return -2;
  if (card.id === 'single-reward_std') return -1;
  return GROUP_ORDER.indexOf(card.group);
}

export function buildChartCards(seriesMap: Record<string, MetricSeriesItem>): ChartCardSpec[] {
  const consumed = new Set<string>();
  const cards: ChartCardSpec[] = [];

  if (seriesMap.loss && seriesMap.eval_loss) {
    consumed.add('loss');
    consumed.add('eval_loss');
    cards.push({
      id: 'combo-loss',
      title: '训练与验证损失',
      group: 'loss',
      description: '对比训练区间平均损失与验证集平均损失',
      unit: 'scalar',
      lines: [
        {
          key: 'loss',
          label: seriesMap.loss.label,
          color: 'var(--accent)',
          unit: 'scalar',
          series: seriesMap.loss,
        },
        {
          key: 'eval_loss',
          label: seriesMap.eval_loss.label,
          color: 'var(--ink-primary)',
          unit: 'scalar',
          series: seriesMap.eval_loss,
        },
      ],
    });
  }

  if (seriesMap.grad_norm && seriesMap.grad_norm_post_clip) {
    consumed.add('grad_norm');
    consumed.add('grad_norm_post_clip');
    cards.push({
      id: 'combo-grad-norm',
      title: '梯度 L2 范数（裁剪前后对比）',
      group: 'gradient',
      description: '对比裁剪前全局梯度范数与优化器更新前裁剪后梯度范数',
      unit: 'scalar',
      lines: [
        {
          key: 'grad_norm',
          label: '裁剪前',
          color: 'var(--ink-primary)',
          unit: 'scalar',
          series: seriesMap.grad_norm,
        },
        {
          key: 'grad_norm_post_clip',
          label: '裁剪后',
          color: 'var(--ink-secondary)',
          unit: 'scalar',
          series: seriesMap.grad_norm_post_clip,
        },
      ],
    });
  }

  const gpuKeys = (['gpu_allocated_bytes', 'gpu_reserved_bytes', 'gpu_peak_allocated_bytes'] as const).filter(
    (k) => seriesMap[k],
  );
  if (gpuKeys.length >= 2) {
    gpuKeys.forEach((k) => consumed.add(k));
    const gpuShort: Record<string, string> = {
      gpu_allocated_bytes: '当前分配',
      gpu_reserved_bytes: '缓存保留',
      gpu_peak_allocated_bytes: '峰值分配',
    };
    cards.push({
      id: 'combo-gpu-mem',
      title: '进程显存分配趋势',
      group: 'resource',
      description: '训练进程 PyTorch 显存分配、缓存保留与 attempt 内峰值',
      unit: 'bytes',
      lines: gpuKeys.map((k) => ({
        key: k,
        label: gpuShort[k] ?? seriesMap[k].label,
        color: metricColor(k, 'resource'),
        unit: 'bytes',
        series: seriesMap[k],
      })),
    });
  }

  const skipInGrid = new Set(['elapsed_seconds', 'num_input_tokens_seen']);
  const remainingKeys = Object.keys(seriesMap).filter((k) => !consumed.has(k) && !skipInGrid.has(k));

  remainingKeys.forEach((key) => {
    const item = seriesMap[key];
    if (!item.points.length) return;
    const title = chartLabel(key, item);
    cards.push({
      id: `single-${key}`,
      title,
      group: item.group,
      description: title === item.label ? item.description : `${item.description} · ${key}`,
      unit: item.unit,
      lines: [
        {
          key,
          label: title,
          color: metricColor(key, item.group),
          unit: item.unit,
          series: item,
        },
      ],
    });
  });

  cards.sort((a, b) => chartPriority(a) - chartPriority(b));
  return cards;
}
