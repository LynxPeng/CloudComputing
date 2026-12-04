import React, { useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import './studio.css';

const stages = [
  ['prepare-data', '数据准备'], ['prepare-model', '分词与模型'], ['pretrain', '预训练'],
  ['continue-pretrain', '继续预训练'], ['sft', '指令微调'], ['grpo', 'GRPO 对齐'], ['evaluate', '评估与交付'],
] as const;
type Stage = typeof stages[number][0];
type JobState = 'waiting' | 'submitted' | 'pending' | 'running' | 'succeeded' | 'failed' | 'canceling' | 'canceled' | 'blocked';
type Run = { id: string; stage: Stage; status: JobState; attempt: number; message?: string | null;
  job_uid?: string | null; result?: Record<string, unknown> | null; config: Record<string, unknown> };
type Experiment = { id: string; name: string; created_at: string; runs?: Run[] };
type Metric = { step?: number; loss?: number; reward?: number; grad_norm?: number; [key: string]: unknown };
type Rollout = { step: number; prompt: string; completion: string; rewards: Record<string, number>; truncated: boolean };
type Observations = { log: string | null; log_truncated: boolean; rollouts: Rollout[] };
type DraftStage = { stage: Stage; config: string };
const statusNames: Record<JobState, string> = { waiting: '等待依赖', submitted: '已提交', pending: '等待资源',
  running: '运行中', succeeded: '已完成', failed: '失败', canceling: '正在取消', canceled: '已取消', blocked: '上游受阻' };
const stageName = (stage: Stage) => stages.find(([key]) => key === stage)?.[1] ?? stage;
const canCancel = new Set<JobState>(['waiting', 'submitted', 'pending', 'running']);

async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch('/api' + path, options);
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const detail = data?.detail;
    throw new Error(typeof detail === 'string' ? detail : detail ? JSON.stringify(detail) : `请求失败 (${response.status})`);
  }
  return response.json() as Promise<T>;
}
function post(data: unknown): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) };
}

function App() {
  const [items, setItems] = useState<Experiment[]>([]);
  const [experimentId, setExperimentId] = useState<string>();
  const [experiment, setExperiment] = useState<Experiment>();
  const [runId, setRunId] = useState<string>();
  const [metrics, setMetrics] = useState<Metric[]>([]);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [creating, setCreating] = useState(false);
  const [inFlight, setInFlight] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let obsolete = false;
    async function refresh() {
      try {
        const list = await api<Experiment[]>('/pipelines');
        if (obsolete) return;
        setItems(list);
        setConnected(true);
        setExperimentId(current => current ?? list[0]?.id);
      } catch { if (!obsolete) setConnected(false); }
    }
    void refresh();
    const timer = setInterval(refresh, 4000);
    return () => { obsolete = true; clearInterval(timer); };
  }, []);

  useEffect(() => {
    let obsolete = false;
    async function refresh() {
      if (!experimentId) return;
      try {
        const next = await api<Experiment>('/pipelines/' + experimentId);
        if (obsolete) return;
        setExperiment(next);
        setRunId(current => next.runs?.some(run => run.id === current) ? current :
          next.runs?.find(run => ['running', 'pending', 'failed'].includes(run.status))?.id ?? next.runs?.[0]?.id);
      } catch (cause) { if (!obsolete) setError(String(cause)); }
    }
    setExperiment(undefined);
    void refresh();
    const timer = setInterval(refresh, 2200);
    return () => { obsolete = true; clearInterval(timer); };
  }, [experimentId]);

  useEffect(() => {
    let obsolete = false;
    setMetrics([]);
    async function refresh() {
      if (!runId) return;
      try {
        const result = await api<{ metrics: Metric[] }>(`/runs/${runId}/metrics`);
        if (!obsolete) setMetrics(result.metrics);
      } catch { if (!obsolete) setMetrics([]); }
    }
    void refresh();
    const timer = setInterval(refresh, 2500);
    return () => { obsolete = true; clearInterval(timer); };
  }, [runId]);

  const run = experiment?.runs?.find(item => item.id === runId);
  const finished = experiment?.runs?.filter(item => item.status === 'succeeded').length ?? 0;
  async function act(action: string, success: string) {
    if (!run) return;
    setInFlight(true); setError(''); setNotice('');
    try {
      await api(`/runs/${run.id}/${action}`, { method: 'POST' });
      setNotice(success);
    } catch (cause) { setError(String(cause)); }
    finally { setInFlight(false); }
  }

  return <div className="workbench">
    <header className="masthead">
      <div className="identity"><span aria-hidden="true" className="mark"><i /><i /><i /></span>
        <div><strong>TrainCloud</strong><span>训练工作台</span></div></div>
      <span className={`connection ${connected === false ? 'offline' : ''}`}>
        {connected === null ? '正在连接' : connected ? '控制平面在线' : '连接中断'}
      </span>
    </header>

    <div className="workspace">
      <aside className="sidebar" aria-label="实验列表">
        <div className="sidebar-head"><h2>实验</h2><button className="primary" onClick={() => { setCreating(true); setNotice(''); }}>新建实验</button></div>
        {items.length === 0 && <p className="muted">创建实验后，任务会出现在这里。</p>}
        {items.map(item => <button key={item.id} className={`experiment ${!creating && item.id === experimentId ? 'selected' : ''}`}
          onClick={() => { setExperimentId(item.id); setCreating(false); setError(''); setNotice(''); }}>
          <strong>{item.name}</strong><span>{new Date(item.created_at).toLocaleString('zh-CN', { hour12: false })}</span>
        </button>)}
      </aside>
      <main>
        {creating ? <Composer onClose={() => setCreating(false)} onCreated={created => {
          setItems(old => [created, ...old.filter(item => item.id !== created.id)]);
          setExperimentId(created.id); setCreating(false); setError(''); setNotice('实验已提交。');
        }} /> : experiment ? <>
          <div className="experiment-heading"><div><h1>{experiment.name}</h1><code>{experiment.id}</code></div>
            <span className="fraction"><strong>{finished}</strong> / {experiment.runs?.length ?? 0} 阶段完成</span></div>
          <nav className="stage-rail" aria-label="训练阶段">
            {stages.map(([stage, name], index) => {
              const item = experiment.runs?.find(candidate => candidate.stage === stage);
              return <button key={stage} disabled={!item} aria-current={item?.id === runId && item ? 'step' : undefined}
                className={`stage ${item?.status ?? 'omitted'} ${item?.id === runId && item ? 'focused' : ''}`}
                onClick={() => { setRunId(item?.id); setError(''); setNotice(''); }}>
                <span>{String(index + 1).padStart(2, '0')}</span><strong>{name}</strong>
                <small>{item ? statusNames[item.status] : '未选择'}</small>
              </button>;
            })}
          </nav>
          {run && <section className="run-panel" aria-label={stageName(run.stage)}>
            <div className="section-head"><div><h2>{stageName(run.stage)}</h2><p className={`state ${run.status}`}>{statusNames[run.status]} <span>· 第 {run.attempt} 次尝试</span></p></div>
              <div className="actions">
                {canCancel.has(run.status) && <button disabled={inFlight} onClick={() => act('cancel', '取消请求已送达。')}>取消任务</button>}
                {['failed', 'canceled'].includes(run.status) && <><button disabled={inFlight} onClick={() => act('retry?resume=true', '已提交断点恢复。')}>从检查点恢复</button>
                  <button disabled={inFlight} onClick={() => act('retry?resume=false', '已提交重新运行。')}>重新运行</button></>}
                {run.result?.export ? <a className="primary" href={`/api/runs/${run.id}/export`}>下载模型</a> : null}
              </div>
            </div>
            {error && <p role="alert" className="error">{error}</p>}
            {notice && <p role="status" className="notice">{notice}</p>}
            {run.message && <p className="run-message">{run.message}</p>}
            <dl className="identifiers"><div><dt>任务 ID</dt><dd>{run.id}</dd></div><div><dt>Kubernetes Job UID</dt><dd>{run.job_uid ?? '等待创建'}</dd></div></dl>
            <MetricPanel records={metrics} />
            <RunObservations key={`${run.id}/${run.attempt}`} run={run} />
            <details><summary>运行配置</summary><pre>{JSON.stringify(run.config, null, 2)}</pre></details>
            {run.result && <details open><summary>交付结果</summary><pre>{JSON.stringify(run.result, null, 2)}</pre></details>}
          </section>}
        </> : <div className="empty"><h1>训练实验</h1><p>选择要运行的阶段，上传数据并提交作业。</p>
          <button className="primary" onClick={() => setCreating(true)}>新建实验</button></div>}
      </main>
    </div>
  </div>;
}

function MetricPanel({ records }: { records: Metric[] }) {
  const loss = records.filter(item => typeof item.loss === 'number');
  const rewards = records.filter(item => typeof item.reward === 'number');
  const plotted = (rewards.length ? rewards : loss).slice(-40);
  const values = plotted.map(item => Number(rewards.length ? item.reward : item.loss));
  const smallest = Math.min(...values), largest = Math.max(...values);
  const newestFirst = [...records].reverse();
  const latest = (key: string) => newestFirst.find(record => typeof record[key] === 'number')?.[key] as number | undefined;
  const elapsed = latest('elapsed_seconds') ?? latest('train_runtime');
  const tokens = latest('num_input_tokens_seen') ?? latest('num_tokens');
  const gpuBytes = latest('gpu_peak_allocated_bytes');
  if (!records.length) return <p className="muted metrics-empty">训练指标将在任务上报后显示。</p>;
  return <>
    {plotted.length > 0 && <section className="metrics">
      <div><h3>{rewards.length ? '奖励' : '训练损失'}</h3><strong>{values.at(-1)?.toFixed(4)}</strong><small>第 {plotted.at(-1)?.step} 步</small></div>
      <div className="plot" aria-label={rewards.length ? '近 40 步奖励' : '近 40 步训练损失'}>{plotted.map((item, index) =>
        <div key={index} style={{ height: `${15 + 85 * ((values[index] - smallest) / (largest - smallest || 1))}%` }}
          title={`第 ${item.step} 步  ${values[index].toFixed(4)}`} />)}</div>
    </section>}
    <dl className="usage">
      {elapsed !== undefined && <div><dt>本次训练耗时</dt><dd>{elapsed.toLocaleString('zh-CN', { maximumFractionDigits: 1 })} 秒</dd></div>}
      {tokens !== undefined && <div><dt>累计 Token</dt><dd>{tokens.toLocaleString('zh-CN')}</dd></div>}
      {gpuBytes !== undefined && <div><dt>进程显存分配峰值</dt><dd>{(gpuBytes / 2 ** 20).toFixed(1)} MiB</dd></div>}
    </dl>
  </>;
}

function RunObservations({ run }: { run: Run }) {
  const [expanded, setExpanded] = useState(run.status === 'failed');
  const [data, setData] = useState<Observations>();
  const [error, setError] = useState('');
  const live = canCancel.has(run.status) || run.status === 'canceling';
  const isGrpo = run.stage === 'grpo';
  const expectsSamples = isGrpo && Boolean(run.result?.rollouts);
  const terminalSuccess = run.status === 'succeeded';

  useEffect(() => {
    if (!expanded) return;
    const request = new AbortController();
    const deadline = Date.now() + 90_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      let waiting = Boolean(run.job_uid);
      try {
        const next = await api<Observations>(`/runs/${run.id}/observations?attempt=${run.attempt}`, { signal: request.signal });
        if (!request.signal.aborted) {
          setData(next);
          setError('');
        }
        // Other nodes can briefly see stale directory entries on shared network storage.
        waiting = waiting && (!next.log || (terminalSuccess && !next.log.includes('"event": "result_committed"'))
          || (expectsSamples && next.rollouts.length === 0));
      } catch (cause) { if (!request.signal.aborted) setError(String(cause)); }
      if (!request.signal.aborted && (live || (waiting && Date.now() < deadline))) {
        timer = setTimeout(refresh, 4000);
      }
    }
    void refresh();
    return () => { request.abort(); if (timer) clearTimeout(timer); };
  }, [expanded, live, run.id, run.attempt, run.job_uid, terminalSuccess, expectsSamples]);

  return <details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{isGrpo ? '作业日志与生成样例' : '作业日志'}</summary>
    {error && <p className="error" role="alert">{error}</p>}
    {!data && expanded && !error && <p className="muted observation-note">正在读取作业记录。</p>}
    {data && <>
      {data.log_truncated && <p className="muted observation-note">显示日志末尾约 64 KiB。</p>}
      {data.log ? <pre className="job-log" aria-label="作业日志">{data.log}</pre> :
        <p className="muted observation-note">{live ? '等待作业写入日志。' : '此次尝试没有保存日志。'}</p>}
      {isGrpo && data.rollouts.length > 0 && <section className="rollout-section" aria-label="GRPO 生成样例">
        <h3>生成样例</h3>
        <ol className="rollout-list">{data.rollouts.map((row, index) => <li key={index}>
          <p className="muted">已完成 {row.step} 步时采样{row.truncated ? ' · 文本已截断' : ''}</p>
          <dl><dt>提示</dt><dd>{row.prompt}</dd><dt>生成结果</dt><dd>{row.completion || '（空文本）'}</dd>
            <dt>奖励分数</dt><dd>{Object.entries(row.rewards).map(([name, score]) => `${name} ${score}`).join(' · ')}</dd>
          </dl>
        </li>)}</ol>
      </section>}
    </>}
  </details>;
}

function Composer({ onClose, onCreated }: { onClose: () => void; onCreated: (item: Experiment) => void }) {
  const [name, setName] = useState('');
  const [steps, setSteps] = useState<DraftStage[]>([{ stage: 'prepare-data', config: '{}' }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [asset, setAsset] = useState('');
  const [plugin, setPlugin] = useState('');
  const [modelAsset, setModelAsset] = useState('');

  async function upload(file: File | undefined, kind: 'dataset' | 'reward' | 'model') {
    if (!file) return;
    setBusy(true); setError('');
    try {
      if (kind === 'reward') {
        const response = await api<{ plugin_id: string }>('/rewards', post({ source: await file.text() }));
        setPlugin(response.plugin_id);
      } else if (kind === 'model') {
        const response = await api<{ model_asset_id: string }>('/models', {
          method: 'POST', headers: { 'Content-Type': 'application/gzip' }, body: file,
        });
        setModelAsset(response.model_asset_id);
      } else {
        const response = await api<{ asset_id: string }>('/datasets', {
          method: 'POST', headers: { 'Content-Type': file.name.toLowerCase().endsWith('.parquet')
            ? 'application/vnd.apache.parquet' : 'application/x-ndjson' }, body: file,
        });
        setAsset(response.asset_id);
        setSteps(current => current.map(step => {
          if (step.stage !== 'prepare-data') return step;
          try { return { ...step, config: JSON.stringify({ ...JSON.parse(step.config), asset_id: response.asset_id }, null, 2) }; }
          catch { return step; }
        }));
      }
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }

  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      const config = steps.map(step => ({ stage: step.stage, config: JSON.parse(step.config) }));
      const item = await api<{ id: string }>('/pipelines', post({ name, stages: config }));
      onCreated({ id: item.id, name, created_at: new Date().toISOString() });
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }

  function toggle(stage: Stage, checked: boolean) {
    setSteps(previous => checked ? stages.flatMap(([key]) => previous.find(item => item.stage === key) ??
      (key === stage ? [{ stage, config: stage === 'prepare-data' && asset ? JSON.stringify({ asset_id: asset }, null, 2) : '{}' }] : [])) :
      previous.filter(item => item.stage !== stage));
  }

  return <form className="composer" onSubmit={submit}>
    <div className="section-head"><h1>新建训练实验</h1><button type="button" onClick={onClose}>返回</button></div>
    <label className="field">实验名称<input required maxLength={128} value={name} onChange={event => setName(event.target.value)} /></label>
    <div className="uploads">
      <label className="field">上传数据 (JSONL 或 Parquet)<input type="file" accept=".jsonl,.ndjson,.parquet" disabled={busy} onChange={event => upload(event.target.files?.[0], 'dataset')} />
        {asset && <code>{asset}</code>}</label>
      <label className="field">上传奖励插件 (Python)<input type="file" accept=".py" disabled={busy} onChange={event => upload(event.target.files?.[0], 'reward')} />
        {plugin && <code>{plugin}</code>}</label>
      <label className="field">导入模型 (.tar.gz)<input type="file" accept=".tar.gz,.tgz" disabled={busy} onChange={event => upload(event.target.files?.[0], 'model')} />
        {modelAsset && <code>model_asset_id: {modelAsset}</code>}</label>
    </div>
    <fieldset><legend>运行阶段</legend><div className="choices">{stages.map(([stage, label]) =>
      <label key={stage}><input type="checkbox" checked={steps.some(item => item.stage === stage)}
        onChange={event => toggle(stage, event.target.checked)} />{label}</label>)}</div></fieldset>
    {steps.map(step => <label className="field config" key={step.stage}>{stageName(step.stage)}配置
      <textarea rows={4} value={step.config} spellCheck={false} onChange={event => {
        const value = event.target.value;
        setSteps(values => values.map(item => item.stage === step.stage ? { ...item, config: value } : item));
      }} /></label>)}
    {error && <p role="alert" className="error">{error}</p>}
    <button className="primary" type="submit" disabled={busy || !steps.length}>提交训练实验</button>
  </form>;
}

createRoot(document.getElementById('root')!).render(<App />);
