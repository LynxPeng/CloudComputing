import { useState } from 'react';
import { methodLabels, objectiveLabels } from '@/shared/domain/fieldLabels';
import { metricLabels, scoreLabels } from '@/shared/domain/evaluation';
import { downloadUrl } from '@/shared/domain/portal';
import { isTrainingStage } from '@/shared/domain/stages';
import {
  asNumber,
  asString,
  formatNumber,
  formatParameters,
  isRecord,
  shortId,
  type Run,
} from '@/shared/domain/types';

function CopyButton({ value, label = '复制' }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard API may be unavailable in insecure contexts
    }
  }
  return (
    <button type="button" className="btn-ghost btn-xs" onClick={handleCopy} title={`复制 ${value}`}>
      {copied ? '已复制' : label}
    </button>
  );
}

function RawJsonDrawer({ title, data }: { title: string; data: unknown }) {
  const text = JSON.stringify(data, null, 2);
  return (
    <details className="raw-json-drawer">
      <summary>
        <span>{title}</span>
      </summary>
      <div className="raw-json-body">
        <div className="raw-json-toolbar">
          <CopyButton value={text} label="复制 JSON" />
        </div>
        <pre className="code-block">{text}</pre>
      </div>
    </details>
  );
}

function ProvenanceList({
  items,
}: {
  items: Array<{ label: string; value?: string; copyable?: boolean; mono?: boolean }>;
}) {
  const valid = items.filter((item): item is { label: string; value: string; copyable?: boolean; mono?: boolean } =>
    Boolean(item.value),
  );
  if (!valid.length) return null;
  return (
    <div className="subpanel">
      <details className="provenance-details">
        <summary>产物详情</summary>
        <dl className="kv-list">
          {valid.map((item) => (
            <div className="kv-row" key={item.label}>
              <dt>{item.label}</dt>
              <dd className={item.mono !== false ? 'mono' : ''}>
                <span className="kv-value">{item.value}</span>
                {item.copyable && <CopyButton value={item.value} />}
              </dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}

function PrepareDataResult({ result }: { result: Record<string, unknown> }) {
  const counts = isRecord(result.counts) ? result.counts : {};
  const removed = isRecord(result.removed) ? result.removed : {};
  const trainCount = asNumber(counts.train) ?? 0;
  const valCount = asNumber(counts.validation) ?? 0;
  const testCount = asNumber(counts.test) ?? 0;
  const complete = [counts.train, counts.validation, counts.test].every((value) => asNumber(value) !== undefined);
  const totalUsable = trainCount + valCount + testCount;
  const duplicates = asNumber(removed.duplicates);
  const emptyRows = asNumber(removed.empty);
  const sourceFormat = (asString(result.source_format) ?? '—').toUpperCase();
  const preview = Array.isArray(result.preview) ? result.preview.filter(isRecord) : [];
  const previewColumns = Array.from(new Set(preview.flatMap((row) => Object.keys(row))));

  const segments = [
    { key: 'train', label: '训练集', count: trainCount, cls: 'seg-train' },
    { key: 'validation', label: '验证集', count: valCount, cls: 'seg-val' },
    { key: 'test', label: '测试集', count: testCount, cls: 'seg-test' },
  ];

  return (
    <div className="result-stack">
      {Array.isArray(result.warnings) && result.warnings.map((warning, index) =>
        typeof warning === 'string' && <div role="status" className="alert alert-warning" key={index}>{warning}</div>)}
      <div className="stat-grid">
        <div className="stat-card">
          <span className="stat-label">可用样本总数</span>
          <strong className="stat-value">{complete ? formatNumber(totalUsable, 0) : '—'}</strong>
          <span className="stat-sub">已按配置处理</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">原始数据格式</span>
          <strong className="stat-value">{sourceFormat}</strong>
          <span className="stat-sub">{result.source_storage === 'hdfs' ? '从 HDFS 读取并校验' : '已转为标准 JSONL 分集'}</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">去重移除</span>
          <strong className="stat-value">{formatNumber(duplicates, 0)}</strong>
          <span className="stat-sub">重复记录条数</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">空值过滤</span>
          <strong className="stat-value">{formatNumber(emptyRows, 0)}</strong>
          <span className="stat-sub">缺失关键字段条数</span>
        </div>
      </div>

      {complete && totalUsable > 0 && (
        <div className="subpanel">
          <h4 className="subpanel-title">数据集划分分布</h4>
          <div className="split-bar" role="img" aria-label="数据集划分比例">
            {segments.map((seg) => {
              const pct = (seg.count / totalUsable) * 100;
              if (pct <= 0) return null;
              return (
                <div
                  key={seg.key}
                  className={`split-seg ${seg.cls}`}
                  style={{ width: `${pct}%` }}
                  title={`${seg.label}: ${seg.count} 条 (${pct.toFixed(1)}%)`}
                />
              );
            })}
          </div>
          <div className="split-legend">
            {segments.map((seg) => {
              const pct = totalUsable > 0 ? (seg.count / totalUsable) * 100 : 0;
              return (
                <div key={seg.key} className="legend-item">
                  <span className={`legend-dot ${seg.cls}`} />
                  <span>{seg.label}</span>
                  <strong className="mono">{formatNumber(seg.count, 0)} 条</strong>
                  <span className="muted">({pct.toFixed(1)}%)</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {preview.length > 0 && previewColumns.length > 0 && (
        <div className="subpanel">
          <h4 className="subpanel-title">清洗后样本预览（前 {preview.length} 条）</h4>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th style={{ width: '3.5rem' }}>#</th>
                  {previewColumns.map((col) => (
                    <th key={col}>{col}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.map((row, idx) => (
                  <tr key={idx}>
                    <td className="mono muted">{idx + 1}</td>
                    {previewColumns.map((col) => {
                      const val = row[col];
                      const display =
                        typeof val === 'string' ? val : val === undefined || val === null ? '—' : JSON.stringify(val);
                      return (
                        <td key={col} className="cell-wrap">
                          {display}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <ProvenanceList
        items={[
          { label: '数据产物目录', value: asString(result.dataset), copyable: true },
          { label: '上传资产 ID', value: asString(result.asset_id), copyable: true },
          { label: '源文件 SHA-256', value: asString(result.source_sha256), copyable: true },
          { label: 'MLflow Run ID', value: asString(result.mlflow_run_id), copyable: true },
        ]}
      />
    </div>
  );
}

function PrepareModelResult({ result }: { result: Record<string, unknown> }) {
  const params = asNumber(result.parameters);
  const vocabSize = asNumber(result.vocab_size);
  const contextLength = asNumber(result.context_length);
  const seqLength = asNumber(result.sample_sequence_length);
  const arch = (asString(result.architecture) ?? 'gpt2').toUpperCase();
  const initMode =
    asString(result.initialization) === 'from-config' ? '从配置随机初始化' : (asString(result.initialization) ?? '—');
  const preflight = isRecord(result.dataset_preflight) ? result.dataset_preflight : null;

  const splitRows: Array<{ key: string; label: string; data: Record<string, unknown> }> = [];
  if (preflight) {
    const labels: Record<string, string> = { train: '训练集', validation: '验证集', test: '测试集' };
    for (const key of ['train', 'validation', 'test']) {
      const entry = preflight[key];
      if (isRecord(entry)) {
        splitRows.push({ key, label: labels[key] ?? key, data: entry });
      }
    }
  }

  return (
    <div className="result-stack">
      <div className="stat-grid">
        <div className="stat-card">
          <span className="stat-label">模型架构</span>
          <strong className="stat-value">{arch}</strong>
          <span className="stat-sub">{initMode}</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">估算参数量</span>
          <strong className="stat-value">{params !== undefined ? formatParameters(params) : '—'}</strong>
          <span className="stat-sub mono">{params !== undefined ? `${formatNumber(params, 0)} params` : ''}</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">分词器词表大小</span>
          <strong className="stat-value">{formatNumber(vocabSize, 0)}</strong>
          <span className="stat-sub">ByteLevel BPE</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">上下文 / 样本长度</span>
          <strong className="stat-value">
            {formatNumber(contextLength, 0)} <span className="stat-slash">/</span> {formatNumber(seqLength, 0)}
          </strong>
          <span className="stat-sub">最大位置 / 打包序列 Token</span>
        </div>
      </div>

      {splitRows.length > 0 && (
        <div className="subpanel">
          <h4 className="subpanel-title">样本缓存与长度预检报告</h4>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>分集</th>
                  <th className="num">文档数</th>
                  <th className="num">打包序列数</th>
                  <th className="num">有效 Token 总数</th>
                  <th className="num">最长文档 Token</th>
                  <th className="num">超长文档数</th>
                </tr>
              </thead>
              <tbody>
                {splitRows.map((row) => {
                  const longer = asNumber(row.data.documents_longer_than_sequence);
                  return (
                    <tr key={row.key}>
                      <td>
                        <strong>{row.label}</strong>
                      </td>
                      <td className="num mono">{formatNumber(row.data.documents, 0)}</td>
                      <td className="num mono">{formatNumber(row.data.samples, 0)}</td>
                      <td className="num mono">{formatNumber(row.data.packed_tokens, 0)}</td>
                      <td className="num mono">{formatNumber(row.data.longest_document_tokens, 0)}</td>
                      <td className="num mono">
                        <span className={longer !== undefined && longer > 0 ? 'pill pill-warn' : 'pill pill-neutral'}>
                          {formatNumber(longer, 0)}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <ProvenanceList
        items={[
          { label: '初始化配置与分词器路径', value: asString(result.model_config), copyable: true },
          { label: '样本缓存目录', value: asString(result.sample_cache), copyable: true },
          { label: '预检报告文件', value: asString(result.preflight), copyable: true },
          { label: 'MLflow Run ID', value: asString(result.mlflow_run_id), copyable: true },
        ]}
      />
    </div>
  );
}

function ReplicaSummary({ distributed, steps }: { distributed: unknown; steps?: number }) {
  if (!isRecord(distributed) || !Array.isArray(distributed.replicas)) return null;
  const rows = distributed.replicas.filter(isRecord);
  if (!rows.length) return null;
  const count = asNumber(distributed.world_size);
  const digest = asString(rows[0].sha256);
  const ranks = new Set(rows.map((row) => row.rank));
  const consistent = count !== undefined && count > 1 && rows.length === count &&
    steps !== undefined && digest && /^[a-f0-9]{64}$/i.test(digest) &&
    new Set(rows.map((row) => row.node)).size === count &&
    rows.every((row, i) => ranks.has(i) && asString(row.node) && row.step === steps && row.sha256 === digest);
  return (
    <div className="subpanel">
      <div className="subpanel-head">
        <h4 className="subpanel-title">分布式训练 · DDP {asString(distributed.backend)?.toUpperCase()}</h4>
        <span className={consistent ? 'pill pill-success' : 'pill pill-warn'}>
          {consistent ? `${count} 个节点的步数与模型权重一致` : '尚未确认副本同步'}
        </span>
      </div>
      <div className="table-wrap">
        <table className="data-table" aria-label="分布式训练副本">
          <thead>
            <tr><th>进程编号</th><th>计算节点</th><th className="num">完成步数</th><th>权重摘要 · SHA-256</th></tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i}>
                <td>Rank {formatNumber(row.rank, 0)}</td>
                <td>{asString(row.node) ?? '—'}</td>
                <td className="num mono">{formatNumber(row.step, 0)}</td>
                <td className="mono" title={asString(row.sha256)}>{asString(row.sha256)?.slice(0, 16) ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function TrainingResult({ result }: { result: Record<string, unknown> }) {
  const method = asString(result.training_method);
  const objective = asString(result.objective);
  const trainable = asNumber(result.trainable_parameters);
  const steps = asNumber(result.steps);
  const params = asNumber(result.parameters);
  const device = asString(result.device);
  const sampleSource = asString(result.sample_source);
  const sampleSourceLabel = sampleSource === 'hdfs' ? 'HDFS'
    : sampleSource === 'prepared_cache' ? '复用准备阶段样本缓存'
    : sampleSource === 'tokenized_on_worker' ? '训练节点实时分词' : sampleSource;

  return (
    <div className="result-stack">
      <div className="stat-grid">
        <div className="stat-card">
          <span className="stat-label">完成训练步数</span>
          <strong className="stat-value">{formatNumber(steps, 0)}</strong>
          <span className="stat-sub">Global Steps</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">模型参数量</span>
          <strong className="stat-value">{params !== undefined ? formatParameters(params) : '—'}</strong>
          <span className="stat-sub mono">{params !== undefined ? `${formatNumber(params, 0)} params` : ''}</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">执行计算设备</span>
          <strong className="stat-value stat-value-sm">{device === 'cpu' ? 'CPU' : device ?? '—'}</strong>
          <span className="stat-sub">{!device ? '暂无设备信息' : device.toLowerCase() === 'cpu' ? 'CPU 模式' : 'GPU 加速'}</span>
        </div>
        {method && <div className="stat-card">
          <span className="stat-label">训练方式</span>
          <strong className="stat-value stat-value-sm">{methodLabels[method] ?? method}</strong>
          {objective && <span className="stat-sub">{objectiveLabels[objective] ?? objective}</span>}
          {trainable !== undefined && <span className="stat-sub">可训练参数 {formatNumber(trainable, 0)}</span>}
        </div>}
        {sampleSourceLabel && (
          <div className="stat-card">
            <span className="stat-label">样本加载方式</span>
            <strong className="stat-value stat-value-sm">{sampleSourceLabel}</strong>
            <span className="stat-sub">{sampleSource === 'hdfs' ? '按版本读取并校验训练与验证分集' : '数据管线'}</span>
          </div>
        )}
      </div>

      <ReplicaSummary distributed={result.distributed} steps={steps} />
      <ProvenanceList
        items={[
          { label: '产出模型目录', value: asString(result.model), copyable: true },
          { label: '可恢复检查点', value: asString(result.checkpoint), copyable: true },
          { label: '父模型版本 ID', value: asString(result.parent_model_version_id), copyable: true },
          { label: '指标记录文件', value: asString(result.metrics), copyable: true },
          { label: 'GRPO 生成样例文件', value: asString(result.rollouts), copyable: true },
          { label: 'MLflow Run ID', value: asString(result.mlflow_run_id), copyable: true },
        ]}
      />
    </div>
  );
}

function EvaluateResult({ run, result }: { run: Run; result: Record<string, unknown> }) {
  const metricType = asString(result.metric) ?? 'perplexity';
  const split = asString(result.split) ?? 'test';
  const splitNames: Record<string, string> = { train: '训练集', validation: '验证集', test: '测试集' };
  const metrics = isRecord(result.metrics) ? result.metrics : {};
  const baseline = isRecord(result.baseline) ? result.baseline : null;
  const baselineMetrics = baseline && isRecord(baseline.metrics) ? baseline.metrics : null;

  const primary = asString(result.primary_metric) ?? metricType;
  const title = primary === 'rougeL' ? 'ROUGE-L' : metricLabels[metricType] ?? metricType;
  const score = asNumber(metrics[primary]);
  const baseScore = asNumber(baselineMetrics?.[primary]);
  const higher = result.higher_is_better ?? metricType !== 'perplexity';
  const ratio = !['perplexity','python'].includes(metricType);
  const samples = asNumber(metrics.samples);
  const available = asNumber(result.available_samples);
  const correct = asNumber(metrics.correct);
  const subjects = isRecord(metrics.subjects) ? metrics.subjects : null;
  const baseSubjects = isRecord(baselineMetrics?.subjects) ? baselineMetrics.subjects : null;
  function display(value?: number) {
    if (value === undefined) return '—';
    return ratio ? `${(value * 100).toFixed(2)}%` : formatNumber(value, 4);
  }

  let deltaText = '';
  let deltaTone = '';
  if (score !== undefined && baseScore !== undefined) {
    const diff = score - baseScore;
    const sign = diff > 0 ? '+' : '';
    if (diff) deltaTone = (diff > 0) === higher ? 'tone-success' : 'tone-warn';
    if (!diff) deltaText = '持平';
    else if (ratio) deltaText = `${sign}${(diff * 100).toFixed(1)} 个百分点`;
    else if (metricType === 'perplexity' && baseScore > 0) deltaText = `${sign}${(diff / baseScore * 100).toFixed(2)}%`;
    else deltaText = sign + formatNumber(diff, 4);
  }
  return (
    <div className="result-stack">
      <div className="eval-hero">
        <div className="eval-score-block">
          <span className="stat-label">{title}（{higher ? '越高越好' : '越低越好'}）</span>
          <strong className="eval-score-main">{display(score)}</strong>
          <div className="eval-meta-row">
            <span className="pill pill-neutral">评估分集：{splitNames[split] ?? split}</span>
            {result.sample_only === true && <span className="pill pill-warn">仅评估了部分样本</span>}
            {samples !== undefined && <span className="pill pill-neutral">
              评估样本：{samples}{available !== undefined && ' / ' + available}
            </span>}
            {correct !== undefined && <span className="pill pill-neutral">答对 {correct} 条</span>}
            {typeof metrics.unparsed === 'number' && <span className="pill pill-neutral">未解析 {metrics.unparsed} 条</span>}
            {Object.entries(metrics).map(([key, value]) => {
              if (key === primary || typeof value !== 'number') return null;
              const extra: Record<string, string> = {mean_nll:'平均 NLL', scored_tokens:'计分 Token',
                masked_loss:'掩码损失', masked_tokens:'掩码词元', correct_tokens:'正确词元'};
              const label = scoreLabels[key] ?? extra[key];
              return label && <span key={key} className="pill pill-neutral">
                {label}：{scoreLabels[key] ? display(value) : formatNumber(value, key.endsWith('_tokens') ? 0 : 4)}
              </span>;
            })}
          </div>
        </div>

        {asString(result.export) && (
          <div className="eval-download-box">
            <div>
              <strong>可移植模型交付包已就绪</strong>
              <p className="muted">包含完整权重、分词器配置与评估报告 (.tar.gz)</p>
            </div>
            <a className="btn-primary" href={downloadUrl(`/tasks/${run.id}/export`)}>
              下载模型包
            </a>
          </div>
        )}
      </div>

      {subjects && <div className="subpanel">
        <h4 className="subpanel-title">分科评测结果</h4>
        <div className="table-wrap">
          <table className="data-table" aria-label="分科评测结果">
            <thead><tr><th>科目</th><th>正确数</th><th>题数</th><th>准确率</th>{baseSubjects && <th>基线准确率</th>}</tr></thead>
            <tbody>{Object.entries(subjects).map(([name, entry]) => {
              if (!isRecord(entry)) return null;
              const base = baseSubjects?.[name];
              return <tr key={name}><th scope="row">{name}</th>
                <td>{asNumber(entry.correct)}</td><td>{asNumber(entry.samples)}</td>
                <td>{display(asNumber(entry.accuracy))}</td>
                {baseSubjects && <td>{display(isRecord(base) ? asNumber(base.accuracy) : undefined)}</td>}
              </tr>;
            })}</tbody>
          </table>
        </div>
      </div>}
      {baseline && baselineMetrics && (
        <div className="subpanel">
          <h4 className="subpanel-title">基线模型对比</h4>
          <div className="compare-grid">
            <div className="compare-card">
              <span className="stat-label">当前评估模型</span>
              <strong className="stat-value">
                {display(score)}
              </strong>
              <span className="mono muted">模型版本 {shortId(asString(result.model_version_id))}</span>
            </div>
            <div className="compare-card">
              <span className="stat-label">对比基线模型</span>
              <strong className="stat-value">
                {display(baseScore)}
              </strong>
              <span className="mono muted">基线版本 {shortId(asString(baseline.model_version_id))}</span>
            </div>
            {deltaText && (
              <div className="compare-card">
                <span className="stat-label">{metricType === 'perplexity' ? '相对变化' : metricType === 'exact_match' ? '匹配率变化' : '分数变化'}</span>
                <strong className={`stat-value stat-value-sm ${deltaTone}`}>
                  {deltaText}
                </strong>
                <span className="stat-sub">同分集同指标对比</span>
              </div>
            )}
          </div>
        </div>
      )}

      <ProvenanceList
        items={[
          { label: '被评估模型版本 ID', value: asString(result.model_version_id), copyable: true },
          { label: '评估数据集目录', value: asString(result.dataset), copyable: true },
          { label: '导出模型压缩包', value: asString(result.export), copyable: true },
          { label: '评估报告路径', value: asString(result.report), copyable: true },
          { label: 'MLflow Run ID', value: asString(result.mlflow_run_id), copyable: true },
        ]}
      />
    </div>
  );
}

export function ResultView({ run }: { run: Run }) {
  const result = run.result;
  if (!result) {
    const message = {
      draft: '任务已加入草稿。执行队列后开始调度。',
      waiting: '任务正在排队，输入版本和租户配额就绪后将自动提交。',
      pending: '等到计算资源可用后，任务会自动开始。',
      submitted: '任务已提交，等待调度。',
      running: '任务完成后，可在这里查看产出。',
      failed: '任务失败，请查看作业日志。',
      blocked: '上游任务未提供所需版本。',
      canceling: '正在取消任务。',
      canceled: '任务已取消。',
      succeeded: '暂无可显示的交付结果。',
    };
    return <div className="empty-card">{message[run.status]}</div>;
  }

  const trackingError = asString(result.tracking_error);

  return (
    <div className="result-view">
      {trackingError && (
        <div className="alert alert-warn" role="status">
          <strong>归档提示：</strong>
          <span>{trackingError}（不影响主产物交付）</span>
        </div>
      )}

      {run.stage === 'prepare-data' && <PrepareDataResult result={result} />}
      {run.stage === 'prepare-model' && <PrepareModelResult result={result} />}
      {isTrainingStage(run.stage) && <TrainingResult result={result} />}
      {run.stage === 'evaluate' && <EvaluateResult run={run} result={result} />}

      <RawJsonDrawer title="查看原始交付结果 JSON" data={result} />
    </div>
  );
}
