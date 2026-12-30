import { Button, Input, Tag, Typography } from 'antd';
import { UploadOutlined } from '@ant-design/icons';
import {
  ASSET_KIND_LABELS,
  formatDateTime,
  type AssetKind,
  type AssetSummary,
  type LaunchPreset,
} from '@/shared/domain/types';
import type { ExampleVersion } from '@/shared/domain/officialExamples';
import { OfficialExamples } from '@/shared/ui/OfficialExamples';
import { ModelViewSwitch } from './ModelViewSwitch';

const { Title, Text } = Typography;

export function AssetListSidebar({
  kind,
  assets,
  filteredAssets,
  selectedId,
  search,
  loading,
  onSearchChange,
  onSelectAsset,
  onPrefetchAsset,
  onOpenTree,
  onOpenUpload,
  onSelectExample,
  onLaunch,
}: {
  kind: AssetKind;
  assets: AssetSummary[];
  filteredAssets: AssetSummary[];
  selectedId?: string;
  search: string;
  loading: boolean;
  onSearchChange: (value: string) => void;
  onSelectAsset: (assetId: string) => void;
  onPrefetchAsset?: (assetId: string) => void;
  onOpenTree: () => void;
  onOpenUpload: () => void;
  onSelectExample: (version: ExampleVersion) => void | Promise<void>;
  onLaunch: (preset: LaunchPreset) => void;
}) {
  return (
    <aside className="sidebar" aria-label={`${ASSET_KIND_LABELS[kind]}列表`}>
      <div className="sidebar-top">
        <Title level={5} style={{ margin: 0 }}>
          {ASSET_KIND_LABELS[kind]}
        </Title>
        <Tag>{assets.length}</Tag>
      </div>

      {kind === 'model' && <ModelViewSwitch tree={false} onChange={onOpenTree} />}

      {kind !== 'report' && (
        <div className="sidebar-action-group">
          <Button type="primary" icon={<UploadOutlined />} block onClick={onOpenUpload}>
            {kind === 'dataset' ? '上传数据集' : '导入模型 (.tar.gz)'}
          </Button>
          <div className="sidebar-action-row">
            <OfficialExamples key={kind} kind={kind} onSelect={onSelectExample} />
            <Button
              block
              onClick={() => onLaunch({ mode: 'task', stage: kind === 'model' ? 'import-model' : 'import-dataset' })}
            >
              从 Hugging Face 导入
            </Button>
          </div>
        </div>
      )}

      {assets.length > 2 && (
        <Input.Search
          allowClear
          size="middle"
          placeholder={`筛选${ASSET_KIND_LABELS[kind]}…`}
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
        />
      )}

      <div className="experiment-list">
        {loading && assets.length === 0 ? (
          <div className="tc-skel-stack" style={{ padding: '4px 2px' }} role="status" aria-label="正在加载列表">
            <div className="tc-skel tc-skel-item" />
            <div className="tc-skel tc-skel-item" />
            <div className="tc-skel tc-skel-item" />
          </div>
        ) : assets.length === 0 ? (
          <div className="sidebar-empty">暂无{ASSET_KIND_LABELS[kind]}</div>
        ) : filteredAssets.length === 0 ? (
          <div className="sidebar-empty">
            <Text type="secondary">未找到匹配项</Text>
          </div>
        ) : (
          filteredAssets.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`experiment-item ${item.id === selectedId ? 'selected' : ''}`}
              onMouseEnter={() => {
                if (item.id !== selectedId) onPrefetchAsset?.(item.id);
              }}
              onClick={() => onSelectAsset(item.id)}
            >
              <div className="asset-item-top">
                <strong className="experiment-name">{item.name}</strong>
                <Tag style={{ marginInlineEnd: 0 }}>v{item.version_count}</Tag>
              </div>
              <div className="experiment-meta">
                <span>{formatDateTime(item.created_at)}</span>
              </div>
            </button>
          ))
        )}
      </div>
    </aside>
  );
}
