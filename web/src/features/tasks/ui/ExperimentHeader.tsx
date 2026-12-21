import { Button, Card, Empty, Progress, Space, Tag, Typography } from 'antd';
import { CopyOutlined, PlusOutlined } from '@ant-design/icons';
import { stageMeta } from '@/shared/domain/stages';
import { STATUS_META, type ExperimentDetail, type LaunchPreset } from '@/shared/domain/types';

const { Title, Text } = Typography;

export function ExperimentHeader({
  expDetail,
  selectedTaskId,
  onSelectTask,
  onCopy,
  onLaunch,
}: {
  expDetail: ExperimentDetail;
  selectedTaskId?: string;
  onSelectTask: (taskId: string) => void;
  onCopy: (id: string, label: string) => void;
  onLaunch: (preset: LaunchPreset) => void;
}) {
  const expTasks = expDetail.tasks;
  const expFinished = expTasks.filter((t) => t.status === 'succeeded').length;
  const expProgressPct = expTasks.length > 0 ? Math.round((expFinished / expTasks.length) * 100) : 0;

  return (
    <>
      <Card size="small">
        <div className="exp-header">
          <div className="exp-title-group">
            <Space align="center" wrap>
              <Title level={3} style={{ margin: 0 }}>
                {expDetail.name}
              </Title>
              <Tag color="gold">实验队列</Tag>
            </Space>
            <details className="provenance-details">
              <summary>实验 ID</summary>
              <Text code>{expDetail.id}</Text>
              <Button
                type="text"
                size="small"
                icon={<CopyOutlined />}
                aria-label="复制实验 ID"
                onClick={() => onCopy(expDetail.id, '实验 ID')}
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
              <Progress
                strokeLinecap="butt"
                percent={expProgressPct}
                size="small"
                showInfo={false}
                strokeColor="var(--teal)"
              />
            </div>
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => onLaunch({ mode: 'task', experimentId: expDetail.id })}
            >
              追加任务到队列
            </Button>
          </Space>
        </div>
      </Card>

      {expTasks.length === 0 ? (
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
                onClick={() => onSelectTask(t.id)}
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
      )}
    </>
  );
}
