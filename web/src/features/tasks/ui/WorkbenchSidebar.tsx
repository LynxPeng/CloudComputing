import { useState, type FormEvent } from 'react';
import { Alert, Button, Empty, Input, Segmented, Typography } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import { stageMeta } from '@/shared/domain/stages';
import { formatDateTime, STATUS_META, type Experiment, type TaskListItem } from '@/shared/domain/types';

const { Title } = Typography;

export type SidebarMode = 'experiments' | 'tasks';

export function WorkbenchSidebar({
  isAdmin,
  sidebarMode,
  experiments,
  allTasks,
  filteredExperiments,
  filteredTasks,
  selectedExpId,
  selectedTaskId,
  search,
  listError,
  creatingQueue,
  onModeChange,
  onSearchChange,
  onSelectExperiment,
  onSelectTask,
  onPrefetchExperiment,
  onPrefetchTask,
  onCreateQueue,
}: {
  isAdmin: boolean;
  sidebarMode: SidebarMode;
  experiments: Experiment[];
  allTasks: TaskListItem[];
  filteredExperiments: Experiment[];
  filteredTasks: TaskListItem[];
  selectedExpId?: string;
  selectedTaskId?: string;
  search: string;
  listError: boolean;
  creatingQueue: boolean;
  onModeChange: (mode: SidebarMode) => void;
  onSearchChange: (value: string) => void;
  onSelectExperiment: (id: string) => void;
  onSelectTask: (id: string) => void;
  onPrefetchExperiment?: (id: string) => void;
  onPrefetchTask?: (id: string) => void;
  onCreateQueue: (name: string) => Promise<void>;
}) {
  const [showNewQueue, setShowNewQueue] = useState(false);
  const [newQueueName, setNewQueueName] = useState('');

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!newQueueName.trim()) return;
    await onCreateQueue(newQueueName.trim());
    setNewQueueName('');
    setShowNewQueue(false);
  }

  return (
    <aside className="sidebar" aria-label="实验队列与任务列表">
      <div className="sidebar-top">
        <Title level={5} style={{ margin: 0 }}>
          {isAdmin ? '全平台任务' : '任务与实验'}
        </Title>
      </div>

      <Segmented
        block
        value={sidebarMode}
        onChange={(val) => onModeChange(val as SidebarMode)}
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
        <form className="inline-queue-form" onSubmit={handleSubmit}>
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
        onChange={(e) => onSearchChange(e.target.value)}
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
                onMouseEnter={() => {
                  if (item.id !== selectedExpId) onPrefetchExperiment?.(item.id);
                }}
                onClick={() => onSelectExperiment(item.id)}
              >
                <strong className="experiment-name">{item.name}</strong>
                <div className="experiment-meta">
                  <span>{formatDateTime(item.created_at)}</span>
                  <span>{item.started_at ? `完成 ${item.succeeded_count} / ${item.task_count}` : `草稿 · ${item.task_count ?? 0} 项`}</span>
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
                onMouseEnter={() => {
                  if (item.id !== selectedTaskId) onPrefetchTask?.(item.id);
                }}
                onClick={() => onSelectTask(item.id)}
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
  );
}
