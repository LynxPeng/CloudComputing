import { useMemo, useState } from 'react';
import { Alert, App as AntdApp, Button, Card, Empty, Space, Tabs, Tag, Typography } from 'antd';
import {
  CopyOutlined,
  DownloadOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  StopOutlined,
} from '@ant-design/icons';
import { downloadUrl } from '@/shared/domain/portal';
import { isImportStage, isTrainingStage, stageMeta } from '@/shared/domain/stages';
import {
  CAN_CANCEL,
  isLiveJobState,
  STATUS_META,
  type AssetKind,
  type LaunchPreset,
} from '@/shared/domain/types';
import { useCopyText } from '@/shared/hooks/useCopyText';
import {
  useCreateExperimentQueue,
  useExperimentDetail,
  useExperimentsList,
  usePrefetchWorkbenchItem,
  useTaskAction,
  useTaskDetail,
  useTasksList,
} from '../api/tasksApi';
import { resolveBlockingUpstream } from '../model/resolveUpstream';
import { ConfigView } from './ConfigView';
import { ExecutionDetails } from './ExecutionDetails';
import { ExperimentHeader } from './ExperimentHeader';
import { TrainingMetrics } from './TrainingMetrics';
import { RunObservations } from './RunObservations';
import { useTaskStream } from '../api/useTaskStream';
import { StreamSummary } from './StreamSummary';
import { TaskOverviewTab } from './TaskOverviewTab';
import { WorkbenchSidebar, type SidebarMode } from './WorkbenchSidebar';

const { Title, Text } = Typography;

type DetailTab = 'overview' | 'metrics' | 'config' | 'logs';

const TONE_TO_TAG: Record<string, string> = {
  neutral: 'default',
  active: 'processing',
  success: 'success',
  warn: 'warning',
  waiting: 'gold',
  danger: 'error',
};

export function TasksWorkbench({
  isAdmin,
  currentUserId,
  showQueue,
  initialTaskId,
  initialExperimentId,
  onLaunch,
  onOpenAsset,
}: {
  isAdmin: boolean;
  currentUserId?: string;
  showQueue?: boolean;
  initialTaskId?: string;
  initialExperimentId?: string;
  onLaunch: (preset: LaunchPreset) => void;
  onOpenAsset: (kind: AssetKind, assetId: string, versionId?: string) => void;
}) {
  const { message } = AntdApp.useApp();
  const copyText = useCopyText();

  const [sidebarMode, setSidebarMode] = useState<SidebarMode>(
    initialExperimentId || showQueue ? 'experiments' : 'tasks',
  );
  const [search, setSearch] = useState('');
  const [selectedExpId, setSelectedExpId] = useState<string | undefined>(initialExperimentId);
  const [selectedTaskId, setSelectedTaskId] = useState<string | undefined>(initialTaskId);
  const [tabOverride, setTabOverride] = useState<{ taskId: string; tab: DetailTab } | null>(null);
  const [actionError, setActionError] = useState('');

  const { data: experiments = [], isError: expListError } = useExperimentsList();
  const { data: allTasks = [], isError: taskListError } = useTasksList();
  const listError = expListError || taskListError;

  const effectiveExpId = useMemo(() => {
    if (selectedExpId && experiments.some((e) => e.id === selectedExpId)) return selectedExpId;
    return experiments[0]?.id;
  }, [selectedExpId, experiments]);

  const { data: expDetail = null, error: expError } = useExperimentDetail(
    effectiveExpId,
    sidebarMode === 'experiments',
  );

  const effectiveTaskId = useMemo(() => {
    if (sidebarMode === 'experiments') {
      const list = expDetail?.tasks ?? [];
      if (selectedTaskId && list.some((t) => t.id === selectedTaskId)) return selectedTaskId;
      const current = list.find((t) => isLiveJobState(t.status) && t.status !== 'waiting')
        ?? list.find((t) => t.status === 'failed')
        ?? list.find((t) => t.status === 'waiting')
        ?? list.at(-1);
      return current?.id;
    }
    if (selectedTaskId) return selectedTaskId;
    return allTasks[0]?.id;
  }, [sidebarMode, expDetail, selectedTaskId, allTasks]);

  const { data: taskDetail = null, error: taskError } = useTaskDetail(effectiveTaskId,
    sidebarMode === 'experiments' && expDetail?.started_at === null ? expDetail.revision : undefined);
  const draft = taskDetail?.status === 'draft';
  const stream = useTaskStream(draft ? undefined : taskDetail?.id, taskDetail?.attempt);

  const trainingStage = taskDetail && !draft ? isTrainingStage(taskDetail.stage) : false;

  const createQueueMutation = useCreateExperimentQueue();
  const taskActionMutation = useTaskAction();
  const { prefetchTask, prefetchExperiment } = usePrefetchWorkbenchItem();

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

  const defaultTab: DetailTab = taskDetail
    ? taskDetail.status === 'failed' && !isImportStage(taskDetail.stage)
      ? 'logs'
      : taskDetail.status === 'running' && trainingStage
        ? 'metrics'
        : 'overview'
    : 'overview';
  const activeTab = tabOverride && taskDetail && tabOverride.taskId === taskDetail.id ? tabOverride.tab : defaultTab;

  const error =
    actionError ||
    (expError instanceof Error ? expError.message : '') ||
    (taskError instanceof Error ? taskError.message : '');

  async function handleCreateQueue(name: string) {
    setActionError('');
    try {
      const created = await createQueueMutation.mutateAsync(name);
      setSelectedExpId(created.id);
      setSidebarMode('experiments');
      message.success('实验队列已创建');
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
      throw cause;
    }
  }

  async function act(action: string, success: string) {
    if (!taskDetail) return;
    setActionError('');
    try {
      await taskActionMutation.mutateAsync({ taskId: taskDetail.id, action });
      message.success(success);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const upstream = useMemo(
    () => resolveBlockingUpstream(taskDetail, expDetail, allTasks),
    [taskDetail, expDetail, allTasks],
  );

  const tabItems = taskDetail
    ? [
        {
          key: 'overview',
          label: '概览与资产血缘',
          children: (
            <TaskOverviewTab
              taskDetail={taskDetail}
              onSelectTask={(id) => {
                setSelectedTaskId(id);
                setActionError('');
              }}
              onOpenAsset={onOpenAsset}
              onLaunch={onLaunch}
            />
          ),
        },
        ...(trainingStage
          ? [
              {
                key: 'metrics',
                label: '训练指标与资源',
                children: (
                  <TrainingMetrics
                    key={`${taskDetail.id}:${taskDetail.attempt}`}
                    taskId={taskDetail.id}
                    attempt={taskDetail.attempt}
                    live={CAN_CANCEL.has(taskDetail.status)}
                    stream={stream?.fresh ? stream.metrics : undefined}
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
              {trainingStage && <ExecutionDetails key={taskDetail.id} run={taskDetail} />}
              <ConfigView run={taskDetail} />
            </>
          ),
        },
        {
          key: 'logs',
          label: taskDetail.stage === 'grpo' ? '日志与生成样例' : '作业日志',
          children: <RunObservations key={`${taskDetail.id}/${taskDetail.attempt}`} run={taskDetail} stream={stream} />,
        },
      ].filter(item => !draft || item.key !== 'logs')
    : [];

  return (
    <div className="workspace">
      <WorkbenchSidebar
        isAdmin={isAdmin}
        sidebarMode={sidebarMode}
        experiments={experiments}
        allTasks={allTasks}
        filteredExperiments={filteredExperiments}
        filteredTasks={filteredTasks}
        selectedExpId={effectiveExpId}
        selectedTaskId={effectiveTaskId}
        search={search}
        listError={listError}
        creatingQueue={createQueueMutation.isPending}
        onModeChange={(val) => {
          setSearch('');
          setActionError('');
          setSidebarMode(val);
          if (val === 'experiments' && !experiments.length) setSelectedTaskId(undefined);
        }}
        onSearchChange={setSearch}
        onSelectExperiment={(id) => {
          setSelectedExpId(id);
          setActionError('');
        }}
        onSelectTask={(id) => {
          setSelectedTaskId(id);
          setActionError('');
        }}
        onPrefetchTask={prefetchTask}
        onPrefetchExperiment={prefetchExperiment}
        onCreateQueue={handleCreateQueue}
      />

      <main className="main-content">
        <div className="experiment-view">
          {!taskDetail && error && <Alert type="error" showIcon title={error} />}
          {sidebarMode === 'experiments' && expDetail && (
            <ExperimentHeader
              key={expDetail.id}
              expDetail={expDetail}
              task={taskDetail}
              canEdit={expDetail.owner_id === currentUserId && !!currentUserId}
              selectedTaskId={effectiveTaskId}
              onSelectTask={(id) => {
                setSelectedTaskId(id);
                setActionError('');
              }}
              onCopy={(id, label) => void copyText(id, label)}
              onLaunch={onLaunch}
            />
          )}

          {taskDetail ? (
            <Card className="task-detail">
              <div className="run-header">
                <div className="run-title-area">
                  <Space align="center" wrap size={8}>
                    <Title level={3} style={{ margin: 0 }}>
                      {stageMeta(taskDetail.stage).label}
                    </Title>
                    <Tag
                      className={taskDetail.status === 'running' ? 'status-tag-live' : undefined}
                      color={TONE_TO_TAG[STATUS_META[taskDetail.status].tone] ?? 'default'}
                    >
                      {STATUS_META[taskDetail.status].label}
                    </Tag>
                    {!draft && <Tag>第 {taskDetail.attempt} 次尝试</Tag>}
                    {sidebarMode === 'tasks' && taskDetail.experiment_id && <Button size="small"
                      onClick={() => {
                        setSelectedExpId(taskDetail.experiment_id!);
                        setSelectedTaskId(taskDetail.id);
                        setSidebarMode('experiments');
                      }}>打开实验队列</Button>}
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
                      loading={taskActionMutation.isPending}
                      onClick={() => void act('cancel', '取消请求已送达控制平面。')}
                    >
                      取消任务
                    </Button>
                  )}
                  {(!isAdmin || taskDetail.owner_id === currentUserId) && ['failed', 'canceled'].includes(taskDetail.status) && (
                    <>
                      {trainingStage && (
                        <Button
                          icon={<PlayCircleOutlined />}
                          disabled={taskDetail.can_retry_resume === false}
                          title={taskDetail.can_retry_resume === false ? '没有可继续训练的完整检查点，请重新运行。' : undefined}
                          loading={taskActionMutation.isPending}
                          onClick={() => void act('retry?resume=true', '已提交断点恢复请求。')}
                        >
                          从检查点恢复
                        </Button>
                      )}
                      <Button
                        icon={<ReloadOutlined />}
                        loading={taskActionMutation.isPending}
                        onClick={() => void act('retry?resume=false', '已提交重新运行请求。')}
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
                  isImportStage(taskDetail.stage) &&
                  taskDetail.status === 'failed' &&
                  taskDetail.message.includes('backoff limit')
                ) && (
                  <Alert
                    type={STATUS_META[taskDetail.status].tone === 'danger' ? 'error'
                      : taskDetail.status === 'running' || taskDetail.status === 'waiting' ? 'info' : 'warning'}
                    showIcon
                    title="任务状态说明"
                    description={taskDetail.message}
                    style={{ marginBottom: 12 }}
                  />
                )}

              {!draft && isImportStage(taskDetail.stage) && <ExecutionDetails key={taskDetail.id} run={taskDetail} />}
              {stream && <StreamSummary data={stream} />}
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
                      onClick={() => void copyText(taskDetail.id, '任务 ID')}
                    />
                  </Space>
                  <Space size={6} wrap>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      Kubernetes Job UID
                    </Text>
                    <Text code>{taskDetail.job_uid ?? (draft ? '草稿未启动' : '等待控制器调度')}</Text>
                  </Space>
                </div>
              </details>
              <Tabs
                className="task-details-tabs"
                activeKey={activeTab}
                onChange={(k) => setTabOverride({ taskId: taskDetail.id, tab: k as DetailTab })}
                items={tabItems}
              />
            </Card>
          ) : effectiveTaskId && !error ? (
            <Card className="detail-skeleton-card" role="status" aria-label="正在加载任务">
              <div className="tc-skel-stack">
                <div className="tc-skel-row">
                  <div className="tc-skel tc-skel-title" />
                  <div className="tc-skel tc-skel-pill" />
                </div>
                <div className="tc-skel tc-skel-line short" />
                <div className="tc-skel-grid">
                  <div className="tc-skel tc-skel-kpi" />
                  <div className="tc-skel tc-skel-kpi" />
                  <div className="tc-skel tc-skel-kpi" />
                </div>
                <div className="tc-skel tc-skel-block" />
              </div>
            </Card>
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
