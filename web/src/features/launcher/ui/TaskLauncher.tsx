import { useState } from 'react';
import type { Experiment, LaunchPreset } from '@/shared/domain/types';
import { useContainerCapacity } from '../api/launcherApi';
import { Composer } from './Composer';
import { SingleTaskForm } from './SingleTaskForm';

export function TaskLauncher({
  isAdmin,
  preset,
  onClose,
  onTaskCreated,
  onPipelineCreated,
}: {
  isAdmin: boolean;
  preset?: LaunchPreset;
  onClose: () => void;
  onTaskCreated: (taskId: string, experimentId?: string | null) => void;
  onPipelineCreated: (experiment: Experiment) => void;
}) {
  const [launcherMode, setLauncherMode] = useState<'task' | 'pipeline'>(preset?.mode ?? 'task');
  const { data: capacities = null, isError: profilesFailed, refetch } = useContainerCapacity();

  return (
    <div className="launcher-page">
      <div className="composer-header">
        <div>
          <h1>{launcherMode === 'pipeline' ? '新建训练流水线' : '发起任务'}</h1>
        </div>
        <div className="run-actions">
          <div className="segmented">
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
              训练流水线
            </button>
          </div>
          <button type="button" className="btn-secondary" onClick={onClose}>
            返回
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

      {launcherMode === 'pipeline' ? (
        <Composer preset={preset} capacities={capacities} isAdmin={isAdmin} onClose={onClose} onCreated={onPipelineCreated} />
      ) : (
        <SingleTaskForm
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
