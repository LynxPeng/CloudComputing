import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { ASSET_KIND_LABELS, formatDateTime, stageMeta, STATUS_META, shortId, type AssetKind, type JobState, type Stage } from '../types';

export function usePolling<T>(path: string, onUnauthorized: () => void, interval = 15000) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    async function load() {
      if (pending || controller.signal.aborted) return;
      pending = true;
      setLoading(true);
      try {
        const result = await api<T>(path, { signal: controller.signal });
        if (!controller.signal.aborted) { setData(result); setError(''); }
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) unauthorized.current();
        else setError('数据更新失败，请重试');
      } finally {
        pending = false;
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, interval);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [path, interval, revision]);
  return { data, error, loading, refresh: useCallback(() => setRevision(v => v + 1), []) };
}

type Overview = {
  assets: Record<AssetKind, number>; versions: number; experiments: number;
  tasks: Record<JobState | 'total', number>; updated_at: string;
  activity: { day: string; submitted: number; succeeded: number }[];
  recent_tasks: { id: string; stage: Stage; status: JobState; experiment_id: string | null; experiment_name: string | null; created_at: string }[];
  recent_assets: { id: string; kind: AssetKind; name: string; version_id: string; version: number; created_at: string }[];
};

export function WorkspaceHome({ onUnauthorized, onLaunch, onOpenTask, onOpenAsset, onNavigate }: {
  onUnauthorized: () => void; onLaunch: () => void; onOpenTask: (id: string, experiment?: string | null) => void;
  onOpenAsset: (kind: AssetKind, id: string, version?: string) => void;
  onNavigate: (tab: 'models' | 'datasets' | 'reports' | 'tasks') => void;
}) {
  const { data, error, loading, refresh } = usePolling<Overview>('/overview', onUnauthorized);
  const max = Math.max(1, ...data?.activity.map(day => day.submitted) ?? []);
  return <main className="overview-page">
    <header className="page-heading"><div><h1>工作台</h1><span className="update-time">{data ? `更新于 ${formatDateTime(data.updated_at)}` : '正在加载…'}</span></div>
      <div className="run-actions"><button className="btn-secondary" onClick={refresh} disabled={loading}>刷新</button><button className="btn-primary" onClick={onLaunch}>发起任务</button></div></header>
    {error && <div className="alert alert-danger" role="alert">{error}</div>}
    <section className="overview-totals" aria-label="资产总览">
      {([{kind:'model', tab:'models'}, {kind:'dataset',tab:'datasets'}, {kind:'report',tab:'reports'}] as const).map(({kind,tab}) =>
        <button className="overview-total" key={kind} onClick={() => onNavigate(tab)}><span>{ASSET_KIND_LABELS[kind]}</span><strong>{data?.assets[kind] ?? '—'}</strong><span className="overview-total-action">查看</span></button>)}
      <button className="overview-total" onClick={() => onNavigate('tasks')}><span>实验队列</span><strong>{data?.experiments ?? '—'}</strong><span className="overview-total-action">查看</span></button>
    </section>
    <section className="task-pulse" aria-label="任务状态">
      <div><span>全部任务</span><strong>{data?.tasks.total ?? '—'}</strong></div>
      <div><span><i className="state-dot active"/>运行中</span><strong>{data ? data.tasks.running + data.tasks.submitted + data.tasks.canceling : '—'}</strong></div>
      <div><span><i className="state-dot waiting"/>等待中</span><strong>{data ? data.tasks.waiting + data.tasks.pending : '—'}</strong></div>
      <div><span><i className="state-dot success"/>已完成</span><strong>{data?.tasks.succeeded ?? '—'}</strong></div>
      <div><span><i className="state-dot danger"/>失败 / 受阻</span><strong>{data ? data.tasks.failed + data.tasks.blocked : '—'}</strong></div>
    </section>
    <div className="overview-columns">
      <section className="panel activity-panel"><div className="panel-head-row"><h2>近七天任务</h2><span className="chart-legend"><i/>提交任务</span></div>
        <div className="activity-chart" role="img" aria-label={data?.activity.map(d => `${d.day}提交${d.submitted}项`).join('，') || '正在加载'}>
          {data?.activity.map(day => <div className="activity-column" key={day.day}><span>{day.submitted}</span><div className="activity-track"><div className="activity-bar" style={{height:`${day.submitted / max * 100}%`}}/></div><span>{day.day.slice(5)}</span></div>)}
        </div>
      </section>
      <section className="panel"><div className="panel-head-row"><h2>最近资产</h2><span className="muted text-xs">{data?.versions ?? '—'} 个版本</span></div>
        <div className="recent-assets">{data?.recent_assets.map(asset => <button key={asset.id} onClick={() => onOpenAsset(asset.kind, asset.id, asset.version_id)}>
          <span className={`asset-mini-icon ${asset.kind}`} aria-hidden="true">{asset.kind === 'model' ? 'M' : asset.kind === 'dataset' ? 'D' : 'R'}</span><span className="recent-asset-name"><strong>{asset.name}</strong><small>{ASSET_KIND_LABELS[asset.kind]} · v{asset.version}</small></span><time>{formatDateTime(asset.created_at)}</time></button>)}
          {data && !data.recent_assets.length && <div className="empty-card"><strong>还没有资产</strong><button className="btn-secondary" onClick={() => onNavigate('datasets')}>上传数据集</button></div>}
        </div>
      </section>
    </div>
    <section className="panel"><div className="panel-head-row"><h2>最近任务</h2><button className="btn-link" onClick={() => onNavigate('tasks')}>全部任务</button></div>
      {data?.recent_tasks.length ? <div className="table-wrap"><table className="data-table"><thead><tr><th>任务</th><th>状态</th><th>实验</th><th>创建时间</th><th/></tr></thead><tbody>
        {data.recent_tasks.map(task => <tr key={task.id}><td><strong>{stageMeta(task.stage).label}</strong><span className="table-secondary">{shortId(task.id)}</span></td><td><span className={`pill pill-${STATUS_META[task.status].tone}`}>{STATUS_META[task.status].label}</span></td><td>{task.experiment_name || '独立任务'}</td><td>{formatDateTime(task.created_at)}</td><td><button className="btn-link" onClick={() => onOpenTask(task.id, task.experiment_id)}>查看</button></td></tr>)}
      </tbody></table></div> : <div className="empty-card">{data ? '暂无任务' : '正在加载…'}</div>}
    </section>
  </main>;
}
