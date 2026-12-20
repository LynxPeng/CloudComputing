import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  BarChartOutlined,
  DatabaseOutlined,
  DeploymentUnitOutlined,
  OrderedListOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
} from '@ant-design/icons';
import { api, ApiError } from '../api';
import {
  ASSET_KIND_LABELS,
  formatDateTime,
  stageMeta,
  STATUS_META,
  type AssetKind,
  type JobState,
  type Stage,
} from '../types';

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
        if (!controller.signal.aborted) {
          setData(result);
          setError('');
        }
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
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, interval);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [path, interval, revision]);
  return { data, error, loading, refresh: useCallback(() => setRevision((v) => v + 1), []) };
}

type Overview = {
  assets: Record<AssetKind, number>;
  versions: number;
  experiments: number;
  tasks: Record<JobState | 'total', number>;
  updated_at: string;
  activity: { day: string; submitted: number; succeeded: number }[];
  recent_tasks: {
    id: string;
    stage: Stage;
    status: JobState;
    experiment_id: string | null;
    experiment_name: string | null;
    created_at: string;
  }[];
  recent_assets: {
    id: string;
    kind: AssetKind;
    name: string;
    version_id: string;
    version: number;
    created_at: string;
  }[];
};

const shortcuts = [
  { kind: 'model', tab: 'models', icon: <DeploymentUnitOutlined /> },
  { kind: 'dataset', tab: 'datasets', icon: <DatabaseOutlined /> },
  { kind: 'report', tab: 'reports', icon: <BarChartOutlined /> },
  { kind: 'queue', tab: 'queue', icon: <OrderedListOutlined /> },
] as const;

export function WorkspaceHome({
  onUnauthorized,
  onLaunch,
  onOpenTask,
  onOpenAsset,
  onNavigate,
}: {
  onUnauthorized: () => void;
  onLaunch: () => void;
  onOpenTask: (id: string, experiment?: string | null) => void;
  onOpenAsset: (kind: AssetKind, id: string, version?: string) => void;
  onNavigate: (tab: 'models' | 'datasets' | 'reports' | 'tasks' | 'queue') => void;
}) {
  const { data, error, loading, refresh } = usePolling<Overview>('/overview', onUnauthorized);
  const max = Math.max(1, ...(data?.activity.map((day) => day.submitted) ?? []));
  const tasks = data?.tasks;
  return (
    <main className="overview-page">
      <header className="page-heading">
        <div>
          <h1>工作台</h1>
          {data && <span className="update-time">更新于 {formatDateTime(data.updated_at)}</span>}
        </div>
        <div className="run-actions">
          <button className="btn-secondary" onClick={refresh} disabled={loading} aria-label="刷新">
            <ReloadOutlined spin={loading} />
          </button>
          <button className="btn-primary" onClick={onLaunch}>
            <PlusOutlined />
            发起任务
          </button>
        </div>
      </header>
      {error && (
        <div className="alert alert-danger" role="alert">
          {error}
        </div>
      )}
      <section className="overview-totals" aria-label="资产总览">
        {shortcuts.map(({ kind, tab, icon }) => (
          <button className={'overview-total ' + kind} key={kind} onClick={() => onNavigate(tab)}>
            <span className="asset-icon" aria-hidden="true">
              {icon}
            </span>
            <span>{kind === 'queue' ? '实验队列' : ASSET_KIND_LABELS[kind]}</span>
            <strong>{(kind === 'queue' ? data?.experiments : data?.assets[kind]) ?? '—'}</strong>
            <RightOutlined aria-hidden="true" />
          </button>
        ))}
      </section>
      <div className="dashboard">
        <section className="panel task-ledger">
          <div className="panel-head-row">
            <h2>最近任务</h2>
            <button className="btn-link" onClick={() => onNavigate('tasks')}>
              全部任务{tasks && ' (' + tasks.total + ')'}
            </button>
          </div>
          <div className="task-pulse" aria-label="任务状态">
            <span>
              <i className="dot-active" />
              运行中 <b>{tasks?.running ?? '—'}</b>
            </span>
            <span>
              <i className="dot-waiting" />
              等待中 <b>{tasks ? tasks.waiting + tasks.pending : '—'}</b>
            </span>
            <span>
              <i className="dot-success" />
              已完成 <b>{tasks?.succeeded ?? '—'}</b>
            </span>
            <span>
              <i className="dot-danger" />
              失败或受阻 <b>{tasks ? tasks.failed + tasks.blocked : '—'}</b>
            </span>
          </div>
          {data?.recent_tasks.length ? (
            data.recent_tasks.map((task) => {
              const state = STATUS_META[task.status];
              return (
                <button
                  key={task.id}
                  className="task-entry"
                  onClick={() => onOpenTask(task.id, task.experiment_id)}
                >
                  <strong>{stageMeta(task.stage).label}</strong>
                  <span className={'pill pill-' + state.tone}>{state.label}</span>
                  <span className="entry-experiment" title={task.experiment_name ?? undefined}>
                    {task.experiment_name || '独立任务'}
                  </span>
                  <time dateTime={task.created_at}>{formatDateTime(task.created_at)}</time>
                  <RightOutlined aria-hidden="true" />
                </button>
              );
            })
          ) : (
            <div className="empty-card">
              {data ? '暂无任务，可从「发起任务」开始。' : error ? '暂无数据' : '正在加载…'}
            </div>
          )}
        </section>
        <aside className="activity-sidebar">
          <section className="panel">
            <div className="panel-head-row">
              <h2>近七天提交</h2>
              <span className="muted text-xs">按 UTC 日期</span>
            </div>
            {data?.activity.length ? (
              <div
                className="activity-chart"
                role="img"
                aria-label={
                  data?.activity.map((d) => d.day + '提交' + d.submitted + '项').join('，') || '暂无数据'
                }
              >
                {data?.activity.map((day) => (
                  <div className="activity-column" key={day.day}>
                    <span>{day.submitted}</span>
                    <div className="activity-track">
                      <div className="activity-bar" style={{ transform: `scaleY(${day.submitted / max})` }} />
                    </div>
                    <span>{day.day.slice(5)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="empty-card">{data ? '暂无提交记录' : error ? '暂无数据' : '正在加载…'}</div>
            )}
          </section>
          <section className="panel">
            <div className="panel-head-row">
              <h2>最近资产</h2>
              <span className="muted text-xs">共 {data?.versions ?? '—'} 个版本</span>
            </div>
            <div className="recent-assets">
              {data?.recent_assets.map((asset) => (
                <button key={asset.id} onClick={() => onOpenAsset(asset.kind, asset.id, asset.version_id)}>
                  <span className={'asset-icon ' + asset.kind} aria-hidden="true">
                    {shortcuts.find((i) => i.kind === asset.kind)?.icon}
                  </span>
                  <span className="recent-asset-name">
                    <strong>{asset.name}</strong>
                    <small>
                      {ASSET_KIND_LABELS[asset.kind]} v{asset.version}
                    </small>
                  </span>
                  <time dateTime={asset.created_at}>{formatDateTime(asset.created_at)}</time>
                </button>
              ))}
              {!data && <div className="empty-card">{error ? '暂无数据' : '正在加载…'}</div>}
              {data && !data.recent_assets.length && (
                <div className="empty-card">
                  暂无资产
                  <button className="btn-link" onClick={() => onNavigate('datasets')}>
                    上传数据集
                  </button>
                </div>
              )}
            </div>
          </section>
        </aside>
      </div>
    </main>
  );
}
