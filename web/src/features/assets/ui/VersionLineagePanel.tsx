import { Alert, Button, Tag, Typography } from 'antd';
import { stageMeta } from '@/shared/domain/stages';
import {
  ASSET_FORMAT_META,
  isRecord,
  shortId,
  SLOT_LABELS,
  STATUS_META,
  type AssetKind,
} from '@/shared/domain/types';
import { useAssetVersionDetail } from '../api/assetsApi';

const { Text } = Typography;

export const FORMAT_TAG_COLOR: Record<string, string> = {
  raw_dataset: 'green',
  prepared_dataset: 'green',
  model_config: 'blue',
  model: 'blue',
  checkpoint: 'blue',
  report: 'default',
};

export function VersionLineagePanel({
  versionId,
  onSelectAsset,
  onOpenTask,
}: {
  versionId: string;
  onSelectAsset: (kind: AssetKind, assetId: string, versionId?: string) => void;
  onOpenTask: (taskId: string) => void;
}) {
  const { data: detail, isLoading, error } = useAssetVersionDetail(versionId);

  if (isLoading) return <div className="lineage-panel muted text-sm">正在加载资产血缘关系…</div>;
  if (error) {
    return (
      <Alert
        type="error"
        showIcon
        title={error instanceof Error ? error.message : String(error)}
        style={{ marginTop: 8 }}
      />
    );
  }
  if (!detail) return null;

  const upstreamEntries = Object.entries(detail.producer_inputs ?? {});

  return (
    <div className="lineage-panel">
      <div className="lineage-grid">
        <div className="lineage-col">
          <h5 className="lineage-col-title">上游输入版本（{upstreamEntries.length}）</h5>
          {upstreamEntries.length === 0 ? (
            <Text type="secondary" style={{ fontSize: 12 }}>
              无上游资产记录
            </Text>
          ) : (
            <div className="lineage-node-list">
              {upstreamEntries.map(([slot, item]) => (
                <button
                  key={slot}
                  type="button"
                  className="lineage-node"
                  onClick={() => onSelectAsset(item.kind ?? 'dataset', item.asset_id, item.id)}
                >
                  <span className="lineage-slot">{SLOT_LABELS[slot] ?? slot}</span>
                  <strong>
                    {item.name ?? shortId(item.asset_id)} · v{item.version}
                  </strong>
                  <span className="muted text-xs">
                    {ASSET_FORMAT_META[item.format]?.label ?? item.format}
                    {item.step !== null && item.step !== undefined ? ` · 第 ${item.step} 步` : ''}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="lineage-arrow" aria-hidden="true">
          →
        </div>

        <div className="lineage-col lineage-col-current">
          <h5 className="lineage-col-title">当前资产版本</h5>
          <div className="lineage-current-box">
            <strong>
              {detail.name} · v{detail.version}
            </strong>
            <Tag color={FORMAT_TAG_COLOR[detail.format] ?? 'default'}>
              {ASSET_FORMAT_META[detail.format]?.label ?? detail.format}
              {detail.step !== null && detail.step !== undefined ? ` · 第 ${detail.step} 步` : ''}
            </Tag>
            {detail.source_run_id ? (
              <Button size="small" onClick={() => onOpenTask(detail.source_run_id!)}>
                查看生产任务 ({shortId(detail.source_run_id, 6)})
              </Button>
            ) : (
              <Text type="secondary" style={{ fontSize: 12 }}>
                {isRecord(detail.metadata?.source) && detail.metadata.source.provider === 'traincloud'
                  ? '来源为 TrainCloud 官方示例'
                  : '由用户上传或导入'}
              </Text>
            )}
          </div>
        </div>

        <div className="lineage-arrow" aria-hidden="true">
          →
        </div>

        <div className="lineage-col">
          <h5 className="lineage-col-title">下游消费任务（{detail.consumers.length}）</h5>
          {detail.consumers.length === 0 ? (
            <Text type="secondary" style={{ fontSize: 12 }}>
              尚无下游任务引用该版本
            </Text>
          ) : (
            <div className="lineage-node-list">
              {detail.consumers.map((consumer) => (
                <button
                  key={`${consumer.id}-${consumer.slot}`}
                  type="button"
                  className="lineage-node"
                  onClick={() => onOpenTask(consumer.id)}
                >
                  <span className="lineage-slot">作为 {SLOT_LABELS[consumer.slot] ?? consumer.slot}</span>
                  <strong>{stageMeta(consumer.stage).label}</strong>
                  <span className="muted text-xs">
                    {consumer.status ? `${STATUS_META[consumer.status]?.label ?? consumer.status} · ` : ''}
                    {consumer.experiment_name || `任务 ${shortId(consumer.id, 8)}`}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
