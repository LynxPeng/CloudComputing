import { Button, Space, Tag, Typography } from 'antd';
import { BranchesOutlined, PlayCircleOutlined } from '@ant-design/icons';
import { formatKindFromFormat, isImportStage, isTrainingStage } from '@/shared/domain/stages';
import {
  ASSET_FORMAT_META,
  CAN_CANCEL,
  shortId,
  SLOT_LABELS,
  type AssetKind,
  type LaunchPreset,
  type TaskDetail,
  type TaskResources,
} from '@/shared/domain/types';
import { TrainingMetrics } from './TrainingMetrics';
import { ResultView } from './ResultView';

const { Text } = Typography;

function formatMib(mib: number) {
  if (mib % 256 === 0) return `${mib / 1024} GiB`;
  return `${mib} MiB`;
}

function ProfileSummary({ resources }: { resources: TaskResources }) {
  return (
    <div className="profile-summary">
      <strong>容器配置（{resources.gpu_resource ? 'GPU 额度 × 1' : '仅 CPU'}）</strong>
      <span>CPU {resources.cpu_cores} 核</span>
      <span>内存 {formatMib(resources.memory_mib)}</span>
      <span>临时磁盘 {formatMib(resources.disk_mib)}</span>
    </div>
  );
}

export function TaskOverviewTab({
  taskDetail,
  onSelectTask,
  onOpenAsset,
  onLaunch,
}: {
  taskDetail: TaskDetail;
  onSelectTask: (taskId: string) => void;
  onOpenAsset: (kind: AssetKind, assetId: string, versionId?: string) => void;
  onLaunch: (preset: LaunchPreset) => void;
}) {
  const draft = taskDetail.status === 'draft';
  const training = !draft && isTrainingStage(taskDetail.stage);

  return (
    <div className="overview-stack">
      <ProfileSummary resources={taskDetail.resources} />
      {(draft || Object.keys(taskDetail.inputs).length > 0 ||
        Object.keys(taskDetail.input_tasks).length > 0 ||
        (taskDetail.outputs ?? []).length > 0) && (
        <div className="subpanel">
          <h4 className="subpanel-title">任务输入与产出资产（实时血缘）</h4>
          <div className="task-io-grid">
            <div>
              <span className="io-col-label">任务输入</span>
              <div className="io-chip-stack">
                {Object.entries(taskDetail.inputs).map(([slot, ver]) => (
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
                {Object.entries(taskDetail.input_tasks)
                  .filter(([slot]) => !(slot in taskDetail.inputs))
                  .map(([slot, sourceTaskId]) => (
                    <button
                      key={slot}
                      type="button"
                      className="io-version-chip io-pending"
                      onClick={() => onSelectTask(sourceTaskId)}
                    >
                      <span className="muted text-xs">{SLOT_LABELS[slot] ?? slot}（{draft ? '虚拟结果' : '等待上游'}）</span>
                      <strong>队列任务 {shortId(sourceTaskId, 8)}</strong>
                    </button>
                  ))}
                {Object.keys(taskDetail.inputs).length === 0 &&
                  Object.keys(taskDetail.input_tasks).length === 0 && (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      无登记输入版本
                    </Text>
                  )}
              </div>
            </div>

            <div>
              <span className="io-col-label">{draft ? '虚拟结果' : `已登记产出与检查点（${(taskDetail.outputs ?? []).length}）`}</span>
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
                    {draft
                      ? ASSET_FORMAT_META[taskDetail.virtual_output.format].label + ' · 执行成功后登记版本'
                      : CAN_CANCEL.has(taskDetail.status)
                      ? '保存完整检查点后，可在这里选择检查点创建分支。'
                      : '暂无登记产出版本'}
                  </Text>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {training && (
        <TrainingMetrics
          key={`${taskDetail.id}:${taskDetail.attempt}`}
          taskId={taskDetail.id}
          attempt={taskDetail.attempt}
          live={CAN_CANCEL.has(taskDetail.status)}
          compact
        />
      )}
      {!draft && !isImportStage(taskDetail.stage) && <ResultView run={taskDetail} />}
    </div>
  );
}
