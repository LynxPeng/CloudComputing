import { methodLabels } from '@/shared/domain/fieldLabels';
import { metricLabels } from '@/shared/domain/evaluation';
import {
  asNumber,
  asString,
  formatBytes,
  formatNumber,
  formatParameters,
  isRecord,
  type AssetVersion,
} from '@/shared/domain/types';

export function VersionMetadataChips({ version }: { version: AssetVersion }) {
  const meta = version.metadata ?? {};
  const chips: Array<{ label: string; value: string }> = [];

  if (version.step !== null && version.step !== undefined) {
    chips.push({ label: '训练步数', value: `第 ${version.step} 步` });
  }
  if (isRecord(meta.source) && meta.source.provider === 'huggingface') {
    chips.push(
      { label: 'Hugging Face', value: String(meta.source.repo_id) },
      { label: '提交', value: String(meta.source.resolved_revision).slice(0, 12) },
    );
    if (isRecord(meta.source.fields)) {
      chips.push({
        label: '字段',
        value: Object.entries(meta.source.fields)
          .map(([k, v]) => k + ' ← ' + v)
          .join(' · '),
      });
    }
    if (isRecord(meta.source.truncated)) {
      const parts = Object.entries(meta.source.truncated)
        .filter(([, v]) => v)
        .map(([k]) => k);
      if (parts.length) chips.push({ label: '已截断', value: parts.join(', ') });
    }
  }
  const arch = asString(meta.architecture);
  const method = asString(meta.training_method);
  if (method) chips.push({label:'训练方式',value:methodLabels[method] ?? method});
  if (arch) chips.push({ label: '架构', value: arch.toUpperCase() });
  const params = asNumber(meta.parameters);
  if (params !== undefined) chips.push({ label: '参数量', value: formatParameters(params) });
  const bytes = asNumber(meta.bytes);
  if (meta.storage === 'hdfs') chips.push({label:'存储',value:meta.source_format ? '个人 HDFS' : 'HDFS'});
  if (typeof meta.rows === 'number') chips.push({label:'记录数',value:meta.rows.toLocaleString()});
  if (bytes !== undefined) chips.push({ label: '文件大小', value: formatBytes(bytes) });
  const sourceFormat = asString(meta.source_format);
  if (sourceFormat) chips.push({ label: '原始格式', value: sourceFormat.toUpperCase() });
  if (isRecord(meta.counts)) {
    const train = asNumber(meta.counts.train) ?? 0;
    const val = asNumber(meta.counts.validation) ?? 0;
    const test = asNumber(meta.counts.test) ?? 0;
    chips.push({
      label: '样本划分',
      value: `训 ${formatNumber(train, 0)} / 验 ${formatNumber(val, 0)} / 测 ${formatNumber(test, 0)}`,
    });
  }
  if (isRecord(meta.metrics)) {
    const key = asString(meta.primary_metric) ?? ('perplexity' in meta.metrics ? 'perplexity' : 'exact_match');
    const metric = asString(meta.metric) ?? key;
    const value = asNumber(meta.metrics[key]);
    if (value !== undefined) chips.push({ label: key === 'rougeL' ? 'ROUGE-L' : metricLabels[metric] ?? metric,
      value: ['python','perplexity'].includes(metric) ? formatNumber(value, 4) : `${(value*100).toFixed(2)}%` });
  }

  if (!chips.length) return null;
  return (
    <div className="version-meta-row">
      {chips.map((chip) => (
        <span className="version-meta-chip" key={chip.label}>
          <span className="muted">{chip.label}</span>
          <strong className="mono">{chip.value}</strong>
        </span>
      ))}
    </div>
  );
}
