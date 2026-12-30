import { lazy, Suspense, useState } from 'react';
import type { Experiment, LaunchPreset } from '@/shared/domain/types';
import { useRates } from '@/shared/api/useRates';
import { useContainerCapacity } from '../api/launcherApi';
import { SingleTaskForm } from './SingleTaskForm';

const Composer = lazy(() => import('./Composer').then(m => ({ default: m.Composer })));

export function TaskLauncher({
  isAdmin,
  currentUserId,
  preset,
  onClose,
  onTaskCreated,
  onPipelineCreated,
}: {
  isAdmin: boolean;
  currentUserId?: string;
  preset?: LaunchPreset;
  onClose: () => void;
  onTaskCreated: (taskId: string, experimentId?: string | null) => void;
  onPipelineCreated: (experiment: Experiment) => void;
}) {
  const [launcherMode, setLauncherMode] = useState<'task' | 'pipeline'>(preset?.mode ?? 'task');
  const { data: capacities = null, isError: profilesFailed, refetch } = useContainerCapacity();
  const pricing = useRates();
  const rates = pricing.isError ? undefined : pricing.data;

  return (
    <div className="launcher-page">
      <div className="composer-header">
        <div>
          <h1>{launcherMode === 'pipeline' ? '七阶段队列模板' : preset?.editTaskId ? '编辑草稿任务' : preset?.experimentId ? '添加队列任务' : '发起任务'}</h1>
        </div>
        <div className="run-actions">
          {!(preset?.experimentId && preset.stage) && <div className="segmented">
            <button
              type="button"
              className={launcherMode === 'task' ? 'active' : ''}
              onClick={() => setLauncherMode('task')}
            >
              单个任务
            </button>
            <button
              type="button"
              className={launcherMode === 'pipeline' ? 'active' : ''}
              onClick={() => setLauncherMode('pipeline')}
            >
              七阶段模板
            </button>
          </div>}
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消并返回
          </button>
        </div>
      </div>

      {profilesFailed && (
        <div className="alert alert-danger" role="alert">
          无法加载可用容器配置。
          <button type="button" className="btn-secondary btn-xs" onClick={() => void refetch()}>
            重新加载
          </button>
        </div>
      )}
      {!capacities && !profilesFailed && <p role="status">正在加载容器配置…</p>}
      {pricing.isError && <div className="alert alert-warn" role="status">
        暂时无法预估模拟积分，仍可提交任务。{' '}
        <button type="button" className="btn-secondary btn-xs" disabled={pricing.isFetching}
          onClick={() => void pricing.refetch()}>重新读取费率</button>
      </div>}
      {pricing.isPending && <p role="status">正在读取模拟积分费率…</p>}

      {launcherMode === 'pipeline' ? (
        <Suspense fallback={<p role="status">正在加载七阶段模板…</p>}>
          <Composer
            preset={preset}
            capacities={capacities}
            rates={rates}
            isAdmin={isAdmin}
            onClose={onClose}
            onCreated={(queue, first) =>
              preset?.experimentId ? onTaskCreated(first, queue.id) : onPipelineCreated(queue)}
          />
        </Suspense>
      ) : (
        <SingleTaskForm
          currentUserId={currentUserId}
          rates={rates}
          capacities={capacities}
          isAdmin={isAdmin}
          preset={preset}
          onClose={onClose}
          onTaskCreated={onTaskCreated}
        />
      )}
    </div>
  );
}
