import { Button, Card, Space, Tag, Typography } from 'antd';
import {
  BranchesOutlined,
  CopyOutlined,
  DownloadOutlined,
  ExperimentOutlined,
  NodeIndexOutlined,
  PlayCircleOutlined,
  RocketOutlined,
  StarOutlined,
} from '@ant-design/icons';
import { downloadUrl } from '@/shared/domain/portal';
import {
  ASSET_FORMAT_META,
  formatDateTime,
  isRecord,
  type AssetDetail,
  type AssetKind,
  type AssetVersion,
  type LaunchPreset,
} from '@/shared/domain/types';
import { VersionMetadataChips } from './VersionMetadataChips';
import { FORMAT_TAG_COLOR, VersionLineagePanel } from './VersionLineagePanel';

const { Text } = Typography;

export function AssetVersionCard({
  kind,
  detail,
  version,
  currentUserId,
  isLineageOpen,
  onCopy,
  onFocusTree,
  onLaunch,
  onPromote,
  onOpenTask,
  onToggleLineage,
  onSelectAssetCrossKind,
}: {
  kind: AssetKind;
  detail: AssetDetail;
  version: AssetVersion;
  currentUserId: string;
  isLineageOpen: boolean;
  onCopy: (id: string, label: string) => void;
  onFocusTree: (versionId: string) => void;
  onLaunch: (preset: LaunchPreset) => void;
  onPromote: (version: AssetVersion) => void;
  onOpenTask: (taskId: string) => void;
  onToggleLineage: (versionId: string) => void;
  onSelectAssetCrossKind: (kind: AssetKind, assetId: string, versionId?: string) => void;
}) {
  const fmt = ASSET_FORMAT_META[version.format] ?? { label: version.format, tone: 'neutral' as const };

  return (
    <Card
      id={'version-' + version.id}
      className={version.format === 'checkpoint' ? 'version-checkpoint-card' : undefined}
      size="small"
    >
      <div className="version-card">
        <div className="version-card-head">
          <Space wrap size={8}>
            <span className="version-tag">v{version.version}</span>
            <Tag color={FORMAT_TAG_COLOR[version.format] ?? 'default'}>{fmt.label}</Tag>
            {version.step !== null && version.step !== undefined && <Tag color="processing">第 {version.step} 步</Tag>}
            <Text type="secondary" style={{ fontSize: 12 }}>
              {formatDateTime(version.created_at)}
            </Text>
          </Space>

          <details className="provenance-details">
            <summary>版本 ID</summary>
            <Text code>{version.id}</Text>
            <Button
              type="text"
              size="small"
              icon={<CopyOutlined />}
              aria-label="复制版本 ID"
              onClick={() => onCopy(version.id, '版本 ID')}
            />
          </details>
        </div>

        <VersionMetadataChips version={version} />

        <div className="version-actions-bar">
          {kind === 'model' && (
            <Button size="small" icon={<BranchesOutlined />} onClick={() => onFocusTree(version.id)}>
              在分支图中查看
            </Button>
          )}
          {version.format === 'checkpoint' && (
            <>
              <Button
                type="primary"
                size="small"
                icon={<BranchesOutlined />}
                onClick={() =>
                  onLaunch({
                    mode: 'task',
                    stage: 'sft',
                    forkMode: 'weights',
                    inputs: { model: version.id },
                  })
                }
              >
                仅加载权重训练
              </Button>
              <Button
                size="small"
                icon={<PlayCircleOutlined />}
                disabled={version.can_full_resume === false}
                onClick={() =>
                  onLaunch({
                    mode: 'task',
                    forkMode: 'resume',
                    resumeCheckpoint: { ...version, name: detail.name, kind: detail.kind },
                  })
                }
              >
                断点续训
              </Button>
              {detail.owner_id === currentUserId && (
                <Button size="small" icon={<StarOutlined />} onClick={() => onPromote(version)}>
                  提升为命名模型
                </Button>
              )}
              <Button
                size="small"
                icon={<ExperimentOutlined />}
                onClick={() =>
                  onLaunch({
                    mode: 'task',
                    stage: 'evaluate',
                    inputs: { model: version.id },
                  })
                }
              >
                发起评估
              </Button>
            </>
          )}

          {version.format === 'model' && (
            <>
              <Button
                type="primary"
                size="small"
                icon={<RocketOutlined />}
                onClick={() =>
                  onLaunch({
                    mode: 'task',
                    stage: 'sft',
                    forkMode: 'weights',
                    inputs: { model: version.id },
                  })
                }
              >
                从此模型发起训练
              </Button>
              <Button
                size="small"
                icon={<ExperimentOutlined />}
                onClick={() =>
                  onLaunch({
                    mode: 'task',
                    stage: 'evaluate',
                    inputs: { model: version.id },
                  })
                }
              >
                发起评估
              </Button>
            </>
          )}

          {version.format === 'model_config' && (
            <Button
              type="primary"
              size="small"
              icon={<RocketOutlined />}
              onClick={() =>
                onLaunch({
                  mode: 'task',
                  stage: 'pretrain',
                  inputs: { model: version.id },
                })
              }
            >
              发起预训练
            </Button>
          )}

          {version.format === 'raw_dataset' && (
            <Button
              type="primary"
              size="small"
              icon={<PlayCircleOutlined />}
              onClick={() =>
                onLaunch({
                  mode: 'task',
                  stage: 'prepare-data',
                  inputs: { source: version.id },
                })
              }
            >
              清洗与划分数据
            </Button>
          )}

          {version.format === 'prepared_dataset' && (
            <>
              <Button
                type="primary"
                size="small"
                icon={<RocketOutlined />}
                onClick={() =>
                  onLaunch({
                    mode: 'task',
                    stage:
                      isRecord(version.metadata?.source) && version.metadata.source.provider === 'traincloud'
                        ? Array.isArray(version.metadata.fields) && version.metadata.fields.includes('completion')
                          ? 'sft'
                          : 'continue-pretrain'
                        : 'pretrain',
                    inputs: { dataset: version.id },
                  })
                }
              >
                用于新训练任务
              </Button>
              <Button
                size="small"
                onClick={() =>
                  onLaunch({
                    mode: 'task',
                    stage: 'prepare-model',
                    inputs: { dataset: version.id },
                  })
                }
              >
                准备分词与模型
              </Button>
            </>
          )}

          {(version.format === 'model' || version.format === 'checkpoint' || version.format === 'report') && (
            <Button size="small" icon={<DownloadOutlined />} href={downloadUrl(`/asset-versions/${version.id}/download`)}>
              {version.format === 'report' ? '下载报告' : '下载模型'}
            </Button>
          )}

          {version.source_run_id && (
            <Button type="text" size="small" onClick={() => onOpenTask(version.source_run_id!)}>
              查看来源任务
            </Button>
          )}

          <Button
            type={isLineageOpen ? 'link' : 'text'}
            size="small"
            icon={<NodeIndexOutlined />}
            onClick={() => onToggleLineage(version.id)}
          >
            {isLineageOpen ? '收起血缘关系' : '查看血缘关系'}
          </Button>
        </div>

        {isLineageOpen && (
          <VersionLineagePanel
            versionId={version.id}
            onSelectAsset={onSelectAssetCrossKind}
            onOpenTask={onOpenTask}
          />
        )}
      </div>
    </Card>
  );
}
