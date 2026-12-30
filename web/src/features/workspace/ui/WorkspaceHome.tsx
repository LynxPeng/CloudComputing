import {
  BarChartOutlined,
  DatabaseOutlined,
  DeploymentUnitOutlined,
  OrderedListOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
} from '@ant-design/icons';
import { stageMeta } from '@/shared/domain/stages';
import { ASSET_KIND_LABELS, formatDateTime, STATUS_META, type AssetKind } from '@/shared/domain/types';
import { useWorkspaceOverview } from '../api/overviewApi';

const shortcuts = [
  { kind: 'model', tab: 'models', icon: <DeploymentUnitOutlined /> },
  { kind: 'dataset', tab: 'datasets', icon: <DatabaseOutlined /> },
  { kind: 'report', tab: 'reports', icon: <BarChartOutlined /> },
  { kind: 'queue', tab: 'queue', icon: <OrderedListOutlined /> },
] as const;

export function WorkspaceHome({
  onLaunch,
  onOpenTask,
  onOpenAsset,
  onNavigate,
}: {
  onLaunch: () => void;
  onOpenTask: (id: string, experiment?: string | null) => void;
  onOpenAsset: (kind: AssetKind, id: string, version?: string) => void;
  onNavigate: (tab: 'models' | 'datasets' | 'reports' | 'tasks' | 'queue') => void;
}) {
  const { data, isError, isFetching, refetch } = useWorkspaceOverview();
  const error = isError ? '数据更新失败，请重试' : '';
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
          <button className="btn-secondary" onClick={() => void refetch()} disabled={isFetching} aria-label="刷新">
            <ReloadOutlined spin={isFetching} />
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
          ) : data ? (
            <div className="empty-card">暂无任务，可从「发起任务」开始。</div>
          ) : error ? (
            <div className="empty-card">暂无数据</div>
          ) : (
            <div className="tc-skel-stack" style={{ paddingTop: 6 }} role="status" aria-label="正在加载最近任务">
              <div className="tc-skel tc-skel-item" />
              <div className="tc-skel tc-skel-item" />
              <div className="tc-skel tc-skel-item" />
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
                aria-label={data.activity.map((d) => d.day + '提交' + d.submitted + '项').join('，') || '暂无数据'}
              >
                {data.activity.map((day) => (
                  <div className="activity-column" key={day.day}>
                    <span>{day.submitted}</span>
                    <div className="activity-track">
                      <div className="activity-bar" style={{ transform: `scaleY(${day.submitted / max})` }} />
                    </div>
                    <span>{day.day.slice(5)}</span>
                  </div>
                ))}
              </div>
            ) : data ? (
              <div className="empty-card">暂无提交记录</div>
            ) : error ? (
              <div className="empty-card">暂无数据</div>
            ) : (
              <div className="tc-skel tc-skel-block" style={{ height: 146 }} role="status" aria-label="正在加载提交记录" />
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
              {!data && (error ? (
                <div className="empty-card">暂无数据</div>
              ) : (
                <div className="tc-skel-stack" role="status" aria-label="正在加载最近资产">
                  <div className="tc-skel tc-skel-item" />
                  <div className="tc-skel tc-skel-item" />
                </div>
              ))}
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
