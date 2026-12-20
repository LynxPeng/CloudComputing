import React, { useEffect, useMemo, useState, type FormEvent } from 'react';
import { ProfileSummary } from './ContainerProfiles';
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Empty,
  Input,
  Progress,
  Segmented,
  Space,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import {
  BranchesOutlined,
  CopyOutlined,
  DownloadOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  StopOutlined,
} from '@ant-design/icons';
import { api, ApiError, post } from '../api';
import { downloadUrl } from '../portal';
import { ConfigView } from './ConfigView';
import { MetricPanel } from './MetricPanel';
import { ResultView } from './ResultView';
import { RunObservations } from './RunObservations';
import {
  ASSET_FORMAT_META,
  CAN_CANCEL,
  formatDateTime,
  shortId,
  SLOT_LABELS,
  STAGES,
  stageMeta,
  STATUS_META,
  type AssetKind,
  type Experiment,
  type ExperimentDetail,
  type LaunchPreset,
  type Metric,
  type TaskDetail,
  type TaskListItem,
} from '../types';

const { Title, Text } = Typography;

type DetailTab = 'overview' | 'metrics' | 'config' | 'logs';
type SidebarMode = 'experiments' | 'tasks';

const TONE_TO_TAG: Record<string, string> = {
  neutral: 'default',
  active: 'processing',
  success: 'success',
  warn: 'warning',
  waiting: 'gold',
  danger: 'error',
};

function formatKindFromFormat(format: string): AssetKind {
  if (format === 'raw_dataset' || format === 'prepared_dataset') return 'dataset';
  if (format === 'report') return 'report';
  return 'model';
}

export function TasksWorkbench({
  isAdmin,
  showQueue,
  initialTaskId,
  initialExperimentId,
  onLaunch,
  onOpenAsset,
  onUnauthorized,
}: {
  isAdmin: boolean;
  showQueue?: boolean;
  initialTaskId?: string;
  initialExperimentId?: string;
  onLaunch: (preset: LaunchPreset) => void;
  onOpenAsset: (kind: AssetKind, assetId: string, versionId?: string) => void;
  onUnauthorized: () => void;
}) {
  const { message } = AntdApp.useApp();
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>(
    initialExperimentId || showQueue ? 'experiments' : 'tasks',
  );
  const [experiments, setExperiments] = useState<Experiment[]>([]);
  const [allTasks, setAllTasks] = useState<TaskListItem[]>([]);
  const [search, setSearch] = useState('');

  const [selectedExpId, setSelectedExpId] = useState<string | undefined>(initialExperimentId);
  const [expDetail, setExpDetail] = useState<ExperimentDetail | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | undefined>(initialTaskId);
  const [taskDetail, setTaskDetail] = useState<TaskDetail | null>(null);
  const [metrics, setMetrics] = useState<Metric[]>([]);

  const [activeTab, setActiveTab] = useState<DetailTab>('overview');
  const [inFlight, setInFlight] = useState(false);
  const [error, setError] = useState('');

  const [listError, setListError] = useState(false);
  const [showNewQueue, setShowNewQueue] = useState(false);
  const [newQueueName, setNewQueueName] = useState('');
  const [creatingQueue, setCreatingQueue] = useState(false);

  useEffect(() => {
    if (initialExperimentId) {
      setSidebarMode('experiments');
      setSelectedExpId(initialExperimentId);
    }
    if (initialTaskId) {
      setSelectedTaskId(initialTaskId);
      if (!initialExperimentId) setSidebarMode('tasks');
    }
  }, [initialTaskId, initialExperimentId]);

  useEffect(() => {
    let obsolete = false;
    async function refresh() {
      try {
        const [exps, tasks] = await Promise.all([
          api<Experiment[]>('/experiments'),
          api<TaskListItem[]>('/tasks?limit=100'),
        ]);
        if (obsolete) return;
        setListError(false);
        setExperiments(exps);
        setAllTasks(tasks);
        setSelectedExpId((curr) => (curr && exps.some((e) => e.id === curr) ? curr : exps[0]?.id));
        if (sidebarMode === 'tasks') {
          setSelectedTaskId((curr) => curr ?? tasks[0]?.id);
        }
      } catch (cause) {
        if (obsolete) return;
        if (cause instanceof ApiError && cause.status === 401) {
          onUnauthorized();
        } else setListError(true);
      }
    }
    void refresh();
    const timer = setInterval(refresh, 4000);
    return () => {
      obsolete = true;
      clearInterval(timer);
    };
  }, [sidebarMode, onUnauthorized]);

  useEffect(() => {
    if (sidebarMode !== 'experiments' || !selectedExpId) {
      setExpDetail(null);
      return;
    }
    let obsolete = false;
    async function refresh() {
      try {
        const next = await api<ExperimentDetail>(`/experiments/${selectedExpId}`);
        if (obsolete) return;
        setExpDetail(next);
        const list = next.tasks ?? next.runs ?? [];
        setSelectedTaskId((curr) =>
          curr && list.some((t) => t.id === curr)
            ? curr
            : (list.find((t) => ['running', 'pending', 'failed'].includes(t.status))?.id ?? list[0]?.id),
        );
      } catch (cause) {
        if (obsolete) return;
        if (cause instanceof ApiError && cause.status === 401) {
          onUnauthorized();
          return;
        }
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    }
    void refresh();
    const timer = setInterval(refresh, 2500);
    return () => {
      obsolete = true;
      clearInterval(timer);
    };
  }, [sidebarMode, selectedExpId, onUnauthorized]);

  useEffect(() => {
    if (!selectedTaskId) {
      setTaskDetail(null);
      return;
    }
    let obsolete = false;
    async function refresh() {
      try {
        const next = await api<TaskDetail>(`/tasks/${selectedTaskId}`);
        if (!obsolete) setTaskDetail(next);
      } catch (cause) {
        if (obsolete) return;
        if (cause instanceof ApiError && cause.status === 401) onUnauthorized();
        else setError(cause instanceof Error ? cause.message : String(cause));
      }
    }
    setTaskDetail(null);
    void refresh();
    const timer = setInterval(refresh, 2500);
    return () => {
      obsolete = true;
      clearInterval(timer);
    };
  }, [selectedTaskId, onUnauthorized]);

  useEffect(() => {
    if (
      !selectedTaskId ||
      taskDetail?.id !== selectedTaskId ||
      !['pretrain', 'continue-pretrain', 'sft', 'grpo'].includes(taskDetail.stage)
    ) {
      setMetrics([]);
      return;
    }
    let obsolete = false;
    setMetrics([]);
    async function refresh() {
      try {
        const res = await api<{ metrics: Metric[] }>(`/tasks/${selectedTaskId}/metrics`);
        if (!obsolete) setMetrics(res.metrics);
      } catch {
        // Keep the last successful sample while the connection recovers.
      }
    }
    void refresh();
    const timer = setInterval(refresh, 2500);
    return () => {
      obsolete = true;
      clearInterval(timer);
    };
  }, [selectedTaskId, taskDetail?.id, taskDetail?.attempt]);

  useEffect(() => {
    if (!taskDetail) return;
    if (taskDetail.status === 'failed' && !taskDetail.stage.startsWith('import-')) {
      setActiveTab('logs');
    } else if (
      taskDetail.status === 'running' &&
      ['pretrain', 'continue-pretrain', 'sft', 'grpo'].includes(taskDetail.stage)
    ) {
      setActiveTab('metrics');
    } else {
      setActiveTab('overview');
    }
  }, [taskDetail?.id]);

  const filteredExperiments = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return experiments;
    return experiments.filter((e) => e.name.toLowerCase().includes(q) || e.id.toLowerCase().includes(q));
  }, [experiments, search]);

  const filteredTasks = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return allTasks;
    return allTasks.filter(
      (t) =>
        stageMeta(t.stage).label.toLowerCase().includes(q) ||
        t.stage.includes(q) ||
        t.id.toLowerCase().includes(q),
    );
  }, [allTasks, search]);

  async function handleCreateQueue(event: FormEvent) {
    event.preventDefault();
    if (!newQueueName.trim()) return;
    setCreatingQueue(true);
    setError('');
    try {
      const created = await api<Experiment>('/experiments', post({ name: newQueueName.trim() }));
      setExperiments((prev) => [created, ...prev]);
      setSelectedExpId(created.id);
      setSidebarMode('experiments');
      setNewQueueName('');
      setShowNewQueue(false);
      message.success('实验队列已创建');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreatingQueue(false);
    }
  }

  async function act(action: string, success: string) {
    if (!taskDetail) return;
    setInFlight(true);
    setError('');
    try {
      await api(`/tasks/${taskDetail.id}/${action}`, { method: 'POST' });
      message.success(success);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        onUnauthorized();
        return;
      }
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setInFlight(false);
    }
  }

  async function copyText(id: string, label: string) {
    try {
      await navigator.clipboard.writeText(id);
      message.success(`已复制${label}`);
    } catch {
      message.warning('复制失败');
    }
  }

  const expTasks = expDetail?.tasks ?? expDetail?.runs ?? [];
  const upstream = Object.entries(taskDetail?.input_tasks ?? {})
    .filter(([slot]) => !taskDetail?.inputs?.[slot])
    .map(([slot, id]) => {
      const task = expTasks.find((t) => t.id === id) ?? allTasks.find((t) => t.id === id);
      const label = SLOT_LABELS[slot] ?? slot;
      return task
        ? label + '：' + stageMeta(task.stage).label + '（' + STATUS_META[task.status].label + '）'
        : label + '：' + shortId(id, 8);
    });
  if (!upstream.length && taskDetail?.status === 'blocked' && expDetail?.mode === 'workflow') {
    const position = expTasks.findIndex((t) => t.id === taskDetail.id);
    const cause = expTasks.find((t, index) => index < position && ['failed', 'canceled'].includes(t.status));
    if (cause) upstream.push(stageMeta(cause.stage).label + '（' + STATUS_META[cause.status].label + '）');
  }
  const expFinished = expTasks.filter((t) => t.status === 'succeeded').length;
  const expProgressPct = expTasks.length > 0 ? Math.round((expFinished / expTasks.length) * 100) : 0;
  const isTrainingStage = taskDetail
    ? ['pretrain', 'continue-pretrain', 'sft', 'grpo'].includes(taskDetail.stage)
    : false;

  const tabItems = taskDetail
    ? [
        {
          key: 'overview',
          label: '概览与资产血缘',
          children: (
            <div className="overview-stack">
              {taskDetail.container_profile && <ProfileSummary profile={taskDetail.container_profile} />}
              {(Object.keys(taskDetail.inputs ?? {}).length > 0 ||
                Object.keys(taskDetail.input_tasks ?? {}).length > 0 ||
                (taskDetail.outputs ?? []).length > 0) && (
                <div className="subpanel">
                  <h4 className="subpanel-title">任务输入与产出资产（实时血缘）</h4>
                  <div className="task-io-grid">
                    <div>
                      <span className="io-col-label">已锁定输入版本</span>
                      <div className="io-chip-stack">
                        {Object.entries(taskDetail.inputs ?? {}).map(([slot, ver]) => (
                          <button
                            key={slot}
                            type="button"
                            className="io-version-chip"
                            onClick={() => onOpenAsset(formatKindFromFormat(ver.format), ver.asset_id, ver.id)}
                          >
                            <span className="muted text-xs">{SLOT_LABELS[slot] ?? slot}</span>
                            <strong>
                              v{ver.version} · {ASSET_FORMAT_META[ver.format]?.label ?? ver.format}
                              {ver.step !== null && ver.step !== undefined ? ` (第 ${ver.step} 步)` : ''}
                            </strong>
                            <span className="mono muted text-xs">{shortId(ver.id, 8)}</span>
                          </button>
                        ))}
                        {Object.entries(taskDetail.input_tasks ?? {})
                          .filter(([slot]) => !(slot in (taskDetail.inputs ?? {})))
                          .map(([slot, sourceTaskId]) => (
                            <button
                              key={slot}
                              type="button"
                              className="io-version-chip io-pending"
                              onClick={() => setSelectedTaskId(sourceTaskId)}
                            >
                              <span className="muted text-xs">{SLOT_LABELS[slot] ?? slot}（等待上游）</span>
                              <strong>队列任务 {shortId(sourceTaskId, 8)}</strong>
                            </button>
                          ))}
                        {Object.keys(taskDetail.inputs ?? {}).length === 0 &&
                          Object.keys(taskDetail.input_tasks ?? {}).length === 0 && (
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              无登记输入版本
                            </Text>
                          )}
                      </div>
                    </div>

                    <div>
                      <span className="io-col-label">
                        已登记产出与检查点（{(taskDetail.outputs ?? []).length}）
                      </span>
                      <div className="io-chip-stack">
                        {(taskDetail.outputs ?? []).map((ver) => (
                          <div key={ver.id} className="io-output-row">
                            <button
                              type="button"
                              className="io-version-chip"
                              onClick={() => onOpenAsset(formatKindFromFormat(ver.format), ver.asset_id, ver.id)}
                            >
                              <Tag color={ver.format === 'checkpoint' ? 'blue' : 'green'}>
                                {ASSET_FORMAT_META[ver.format]?.label ?? ver.format}
                                {ver.step !== null && ver.step !== undefined ? ` · 第 ${ver.step} 步` : ''}
                              </Tag>
                              <span className="mono muted text-xs">
                                v{ver.version} · {shortId(ver.id, 8)}
                              </span>
                            </button>
                            {ver.format === 'checkpoint' && (
                              <Space size={6} style={{ paddingTop: 4 }}>
                                <Button
                                  size="small"
                                  icon={<BranchesOutlined />}
                                  onClick={() =>
                                    onLaunch({
                                      mode: 'task',
                                      stage: 'sft',
                                      forkMode: 'weights',
                                      inputs: { model: ver.id },
                                    })
                                  }
                                >
                                  仅加载权重训练
                                </Button>
                                <Button
                                  size="small"
                                  type="text"
                                  icon={<PlayCircleOutlined />}
                                  disabled={!ver.can_full_resume}
                                  onClick={() =>
                                    onLaunch({
                                      mode: 'task',
                                      forkMode: 'resume',
                                      resumeCheckpoint: ver,
                                    })
                                  }
                                >
                                  断点续训
                                </Button>
                              </Space>
                            )}
                          </div>
                        ))}
                        {(taskDetail.outputs ?? []).length === 0 && (
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            {CAN_CANCEL.has(taskDetail.status)
                              ? '保存完整检查点后，可在这里选择检查点创建分支。'
                              : '暂无登记产出版本'}
                          </Text>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {isTrainingStage && (
                <MetricPanel
                  key={taskDetail.id + taskDetail.attempt}
                  taskId={taskDetail.id}
                  attempt={taskDetail.attempt}
                  live={CAN_CANCEL.has(taskDetail.status)}
                  compact
                  records={metrics}
                />
              )}
              {!taskDetail.stage.startsWith('import-') && <ResultView run={taskDetail} />}
            </div>
          ),
        },
        ...(isTrainingStage
          ? [
              {
                key: 'metrics',
                label: '训练指标与资源',
                children: (
                  <MetricPanel
                    key={taskDetail.id + taskDetail.attempt}
                    taskId={taskDetail.id}
                    attempt={taskDetail.attempt}
                    live={CAN_CANCEL.has(taskDetail.status)}
                    records={metrics}
                  />
                ),
              },
            ]
          : []),
        {
          key: 'config',
          label: '运行配置',
          children: (
            <>
              {isTrainingStage && <ExecutionDetails key={taskDetail.id} run={taskDetail} />}
              <ConfigView run={taskDetail} />
            </>
          ),
        },
        {
          key: 'logs',
          label: taskDetail.stage === 'grpo' ? '日志与生成样例' : '作业日志',
          children: <RunObservations key={`${taskDetail.id}/${taskDetail.attempt}`} run={taskDetail} />,
        },
      ]
    : [];

  return (
    <div className="workspace">
      <aside className="sidebar" aria-label="实验队列与任务列表">
        <div className="sidebar-top">
          <Title level={5} style={{ margin: 0 }}>
            {isAdmin ? '全平台任务' : '任务与实验'}
          </Title>
        </div>

        <Segmented
          block
          value={sidebarMode}
          onChange={(val) => {
            setSearch('');
            setError('');
            setSidebarMode(val as SidebarMode);
            if (val === 'experiments' && !experiments.length) setSelectedTaskId(undefined);
          }}
          options={[
            { label: `全部任务 (${allTasks.length})`, value: 'tasks' },
            { label: `实验队列 (${experiments.length})`, value: 'experiments' },
          ]}
        />

        {sidebarMode === 'experiments' && (
          <Button icon={<PlusOutlined />} block onClick={() => setShowNewQueue((v) => !v)}>
            新建实验队列
          </Button>
        )}

        {showNewQueue && sidebarMode === 'experiments' && (
          <form className="inline-queue-form" onSubmit={handleCreateQueue}>
            <Input
              size="small"
              maxLength={128}
              placeholder="输入实验队列名称…"
              value={newQueueName}
              disabled={creatingQueue}
              onChange={(e) => setNewQueueName(e.target.value)}
            />
            <Button type="primary" size="small" htmlType="submit" loading={creatingQueue}>
              创建
            </Button>
          </form>
        )}

        <Input.Search
          allowClear
          placeholder={sidebarMode === 'experiments' ? '筛选实验名称…' : '筛选阶段或任务 ID…'}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />

        {listError && <Alert type="error" title="列表更新失败，正在重试" />}
        <div className="experiment-list">
          {sidebarMode === 'experiments' ? (
            filteredExperiments.length === 0 ? (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={search ? '未找到匹配的实验' : '暂无实验队列'}
              />
            ) : (
              filteredExperiments.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`experiment-item ${item.id === selectedExpId ? 'selected' : ''}`}
                  onClick={() => {
                    setSelectedExpId(item.id);
                    setError('');
                  }}
                >
                  <strong className="experiment-name">{item.name}</strong>
                  <div className="experiment-meta">
                    <span>{formatDateTime(item.created_at)}</span>
                    <span>{item.mode === 'queue' ? '实验队列' : item.mode === 'workflow' ? '流水线' : ''}</span>
                  </div>
                </button>
              ))
            )
          ) : filteredTasks.length === 0 ? (
            !listError && (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={search ? '未找到匹配的任务' : '暂无任务'} />
            )
          ) : (
            filteredTasks.map((item) => {
              const st = STATUS_META[item.status];
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`experiment-item ${item.id === selectedTaskId ? 'selected' : ''}`}
                  onClick={() => {
                    setSelectedTaskId(item.id);
                    setError('');
                  }}
                >
                  <div className="asset-item-top">
                    <strong className="experiment-name">{stageMeta(item.stage).label}</strong>
                    <span className={`node-dot dot-${st.tone}`} title={st.label} />
                  </div>
                  <div className="experiment-meta">
                    <span>
                      {st.label} · {item.experiment_id ? '队列' : '独立'}
                    </span>
                    <time title={item.id}>{formatDateTime(item.created_at)}</time>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <main className="main-content">
        <div className="experiment-view">
          {!taskDetail && error && <Alert type="error" showIcon title={error} />}
          {sidebarMode === 'experiments' && expDetail && (
            <>
              <Card size="small">
                <div className="exp-header">
                  <div className="exp-title-group">
                    <Space align="center" wrap>
                      <Title level={3} style={{ margin: 0 }}>
                        {expDetail.name}
                      </Title>
                      <Tag color={expDetail.mode === 'queue' ? 'gold' : 'default'}>
                        {expDetail.mode === 'queue' ? 'FIFO 实验队列' : '七阶段流水线'}
                      </Tag>
                    </Space>
                    <details className="provenance-details">
                      <summary>实验 ID</summary>
                      <Text code>{expDetail.id}</Text>
                      <Button
                        type="text"
                        size="small"
                        icon={<CopyOutlined />}
                        aria-label="复制实验 ID"
                        onClick={() => copyText(expDetail.id, '实验 ID')}
                      />
                    </details>
                  </div>

                  <Space align="center" size={16} wrap>
                    <div style={{ minWidth: 190 }}>
                      <div className="exp-progress-text">
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          完成进度
                        </Text>
                        <Text strong style={{ fontSize: 12 }}>
                          {expFinished} / {expTasks.length}
                        </Text>
                      </div>
                      <Progress strokeLinecap="butt" percent={expProgressPct} size="small" showInfo={false} strokeColor="var(--teal)" />
                    </div>
                    {expDetail.mode === 'queue' && (
                      <Button
                        type="primary"
                        icon={<PlusOutlined />}
                        onClick={() => onLaunch({ mode: 'task', experimentId: expDetail.id })}
                      >
                        追加任务到队列
                      </Button>
                    )}
                  </Space>
                </div>
              </Card>

              {expDetail.mode === 'queue' ? (
                expTasks.length === 0 ? (
                  <Card>
                    <Empty description="该实验队列尚无任务">
                      <Button
                        type="primary"
                        icon={<PlusOutlined />}
                        onClick={() => onLaunch({ mode: 'task', experimentId: expDetail.id })}
                      >
                        追加第一个任务
                      </Button>
                    </Empty>
                  </Card>
                ) : (
                  <nav className="queue-strip" aria-label="实验队列任务">
                    {expTasks.map((t, index) => {
                      const st = STATUS_META[t.status];
                      const isSel = t.id === selectedTaskId;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          className={`stage-node tone-${st.tone} ${isSel ? 'selected' : ''}`}
                          onClick={() => {
                            setSelectedTaskId(t.id);
                            setError('');
                          }}
                        >
                          <div className="stage-node-top">
                            <span className="stage-index">#{index + 1}</span>
                            <span className={`node-dot dot-${st.tone}`} />
                          </div>
                          <strong className="stage-node-title">{stageMeta(t.stage).label}</strong>
                          <span className="stage-node-status">{st.label}</span>
                        </button>
                      );
                    })}
                  </nav>
                )
              ) : (
                <nav className="stage-stepper" aria-label="训练流水线阶段">
                  {STAGES.map((stage, index) => {
                    const item = expTasks.find((candidate) => candidate.stage === stage.key);
                    const statusInfo = item ? STATUS_META[item.status] : null;
                    const isSelected = Boolean(item && item.id === selectedTaskId);
                    return (
                      <button
                        key={stage.key}
                        type="button"
                        disabled={!item}
                        className={`stage-node ${item ? `tone-${statusInfo?.tone ?? 'neutral'}` : 'omitted'} ${
                          isSelected ? 'selected' : ''
                        }`}
                        onClick={() => {
                          setSelectedTaskId(item?.id);
                          setError('');
                        }}
                      >
                        <div className="stage-node-top">
                          <span className="stage-index">{String(index + 1).padStart(2, '0')}</span>
                          {statusInfo && <span className={`node-dot dot-${statusInfo.tone}`} />}
                        </div>
                        <strong className="stage-node-title">{stage.label}</strong>
                        <span className="stage-node-status">{statusInfo ? statusInfo.label : '未包含'}</span>
                      </button>
                    );
                  })}
                </nav>
              )}
            </>
          )}

          {taskDetail ? (
            <Card className="task-detail">
              <div className="run-header">
                <div className="run-title-area">
                  <Space align="center" wrap size={8}>
                    <Title level={3} style={{ margin: 0 }}>
                      {stageMeta(taskDetail.stage).label}
                    </Title>
                    <Tag color={TONE_TO_TAG[STATUS_META[taskDetail.status].tone] ?? 'default'}>
                      {STATUS_META[taskDetail.status].label}
                    </Tag>
                    <Tag>第 {taskDetail.attempt} 次尝试</Tag>
                    {!taskDetail.experiment_id && <Tag>独立任务</Tag>}
                  </Space>
                  <div style={{ marginTop: 4 }}>
                    <Text type="secondary" style={{ fontSize: 13 }}>
                      {stageMeta(taskDetail.stage).desc}
                    </Text>
                  </div>
                </div>

                <Space wrap>
                  {CAN_CANCEL.has(taskDetail.status) && (
                    <Button
                      danger
                      icon={<StopOutlined />}
                      loading={inFlight}
                      onClick={() => act('cancel', '取消请求已送达控制平面。')}
                    >
                      取消任务
                    </Button>
                  )}
                  {['failed', 'canceled'].includes(taskDetail.status) && (
                    <>
                      {isTrainingStage && (
                        <Button
                          icon={<PlayCircleOutlined />}
                          loading={inFlight}
                          onClick={() => act('retry?resume=true', '已提交断点恢复请求。')}
                        >
                          从检查点恢复
                        </Button>
                      )}
                      <Button
                        icon={<ReloadOutlined />}
                        loading={inFlight}
                        onClick={() => act('retry?resume=false', '已提交重新运行请求。')}
                      >
                        重新运行
                      </Button>
                    </>
                  )}
                  {taskDetail.result?.export ? (
                    <Button type="primary" icon={<DownloadOutlined />} href={downloadUrl(`/tasks/${taskDetail.id}/export`)}>
                      下载模型包
                    </Button>
                  ) : null}
                </Space>
              </div>

              {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }} />}
              {taskDetail.status === 'blocked' && upstream.length > 0 && (
                <Alert type="error" showIcon title="上游任务未提供所需版本" description={upstream.join('，')} />
              )}
              {taskDetail.message &&
                !(taskDetail.status === 'blocked' && upstream.length) &&
                !(
                  taskDetail.stage.startsWith('import-') &&
                  taskDetail.status === 'failed' &&
                  taskDetail.message.includes('backoff limit')
                ) && (
                  <Alert
                    type={STATUS_META[taskDetail.status].tone === 'danger' ? 'error' : 'warning'}
                    showIcon
                    title="任务状态说明"
                    description={
                      taskDetail.message === 'Waiting for the selected task output'
                        ? '正在等待上游任务输出'
                        : taskDetail.message === 'The selected task did not publish its output'
                          ? '所选上游任务未发布所需的输出版本。'
                          : taskDetail.message === 'An upstream run did not succeed'
                            ? '此前的训练阶段未成功，请在流水线中查看上游任务。'
                            : taskDetail.message
                    }
                    style={{ marginBottom: 12 }}
                  />
                )}

              {taskDetail.stage.startsWith('import-') && <ExecutionDetails key={taskDetail.id} run={taskDetail} />}
              <details className="provenance-details">
                <summary>任务与调度标识</summary>
                <div className="run-meta-strip">
                  <Space size={6} wrap>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      任务 ID
                    </Text>
                    <Text code>{taskDetail.id}</Text>
                    <Button
                      type="text"
                      size="small"
                      icon={<CopyOutlined />}
                      aria-label="复制任务 ID"
                      onClick={() => copyText(taskDetail.id, '任务 ID')}
                    />
                  </Space>
                  <Space size={6} wrap>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      Kubernetes Job UID
                    </Text>
                    <Text code>{taskDetail.job_uid ?? '等待控制器调度'}</Text>
                  </Space>
                </div>
              </details>
              <Tabs className="task-details-tabs" activeKey={activeTab} onChange={(k) => setActiveTab(k as DetailTab)} items={tabItems} />
            </Card>
          ) : selectedTaskId && !error ? (
            <div className="detail-loading muted" role="status">正在加载任务…</div>
          ) : error || listError || (sidebarMode === 'experiments' && expDetail) ? null : (
            <Card className="hero-empty-card" style={{ margin: '24px auto' }}>
              <Empty description={sidebarMode === 'tasks' ? '还没有选中任务' : '请选择实验队列'}>
                <Space>
                  <Button type="primary" icon={<PlusOutlined />} onClick={() => onLaunch({ mode: 'task' })}>
                    基于资产发起任务
                  </Button>
                  <Button onClick={() => onLaunch({ mode: 'pipeline' })}>七阶段端到端模板</Button>
                </Space>
              </Empty>
            </Card>
          )}
        </div>
      </main>
    </div>
  );
}

function ExecutionDetails({ run }: { run: TaskDetail }) {
  const importing = run.stage.startsWith('import-');
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let obsolete = false;
    setData(null);
    async function refresh() {
      try {
        const response = await api<Record<string, Record<string, unknown> | null>>(
          importing ? '/imports/' + run.id : '/tasks/' + run.id + '/training-config',
        );
        if (!obsolete) {
          setData(response[importing ? 'progress' : 'effective']);
          setError('');
        }
      } catch (e) {
        if (!obsolete) setError(String(e));
      }
    }
    void refresh();
    const timer = CAN_CANCEL.has(run.status) ? setInterval(refresh, 2500) : undefined;
    return () => {
      obsolete = true;
      clearInterval(timer);
    };
  }, [run.id, run.attempt, run.status, importing]);
  if (error) return <Alert type="warning" title={error} />;
  if (importing) {
    const phases: Record<string, string> = {
      resolving: '解析仓库',
      downloading: '下载中',
      validating: '检查模型',
      complete: run.status === 'succeeded' ? '导入完成' : '登记资产',
      failed: '导入失败',
    };
    const parts = ['file', 'split', 'rows', 'bytes_downloaded', 'resolved_revision']
      .map((k, i) =>
        data?.[k] == null ? '' : ['文件', '分集', '行数', '字节', '提交'][i] + ' ' + String(data[k]),
      )
      .filter(Boolean);
    const failure = String(data?.error ?? '');
    const networkError =
      /Network is unreachable|Failed to establish a new connection|timed out|NameResolutionError/i.test(failure);
    return (
      <Alert
        type={data?.error ? 'error' : run.status === 'succeeded' ? 'success' : 'info'}
        title={[
          run.config.repo_id,
          CAN_CANCEL.has(run.status) || run.status === 'succeeded' ? phases[String(data?.phase)] : null,
        ]
          .filter(Boolean)
          .join(' · ')}
        description={
          <div style={{ overflowWrap: 'anywhere' }}>
            {networkError ? (
              <>
                <p>导入任务无法连接 Hugging Face。请检查集群网络后重新运行。</p>
                <details>
                  <summary>错误详情</summary>
                  {failure}
                </details>
              </>
            ) : (
              failure || parts.join(' · ')
            )}
          </div>
        }
      />
    );
  }
  if (!data?.trainer_arguments) return <p className="muted">暂无执行参数</p>;
  const args = data.trainer_arguments as Record<string, unknown>;
  return (
    <div className="subpanel">
      <h4 className="subpanel-title">实际执行参数</h4>
      <p>
        {String(args.optim)} · {String(args.lr_scheduler_type)} · 批大小 {String(args.per_device_train_batch_size)}{' '}
        × 累积 {String(args.gradient_accumulation_steps)} 步 · {args.bf16 ? 'BF16' : args.fp16 ? 'FP16' : 'FP32'}
      </p>
      <details>
        <summary>查看训练器、优化器参数组与数据配置</summary>
        <pre className="code-block">{JSON.stringify(data, null, 2)}</pre>
      </details>
    </div>
  );
}
