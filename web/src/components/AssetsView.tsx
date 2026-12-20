import React, { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Alert, App as AntdApp, Button, Card, Checkbox, Empty, Input, Modal, Space, Tag, Typography } from 'antd';
import {
  BranchesOutlined,
  CopyOutlined,
  DownloadOutlined,
  EditOutlined,
  ExperimentOutlined,
  NodeIndexOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  RocketOutlined,
  StarOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import { api, ApiError, post } from '../api';
import { downloadUrl } from '../portal';
import { ModelTreeView, ModelViewSwitch } from './ModelTreeView';
import { OfficialExamples } from './OfficialExamples';
import {
  asNumber,
  asString,
  ASSET_FORMAT_META,
  ASSET_KIND_LABELS,
  formatBytes,
  formatDateTime,
  formatNumber,
  formatParameters,
  isRecord,
  shortId,
  SLOT_LABELS,
  stageMeta,
  STATUS_META,
  type AssetDetail,
  type AssetKind,
  type AssetSummary,
  type AssetVersion,
  type AssetVersionDetail,
  type LaunchPreset,
} from '../types';

const { Title, Text } = Typography;

const KIND_DESCRIPTIONS: Record<AssetKind, string> = {
  model: '导入模型包，或从训练任务生成模型和检查点。',
  dataset: '上传数据后，选择一个版本进行清洗和划分。',
  report: '评估完成后，可在这里下载报告、查看模型和测试集来源。',
};

const FORMAT_TAG_COLOR: Record<string, string> = {
  raw_dataset: 'green',
  prepared_dataset: 'green',
  model_config: 'blue',
  model: 'blue',
  checkpoint: 'blue',
  report: 'default',
};

function VersionMetadataChips({ version }: { version: AssetVersion }) {
  const meta = version.metadata ?? {};
  const chips: Array<{ label: string; value: string }> = [];

  if (version.step !== null && version.step !== undefined) {
    chips.push({ label: '训练步数', value: `第 ${version.step} 步` });
  }
  if (isRecord(meta.source) && meta.source.provider === 'huggingface') {
    chips.push(
      { label: 'Hugging Face', value: String(meta.source.repo_id) },
      { label: '提交', value: String(meta.source.resolved_revision).slice(0, 12) },
    );
    if (isRecord(meta.source.fields))
      chips.push({
        label: '字段',
        value: Object.entries(meta.source.fields)
          .map(([k, v]) => k + ' ← ' + v)
          .join(' · '),
      });
    if (isRecord(meta.source.truncated)) {
      const parts = Object.entries(meta.source.truncated)
        .filter(([, v]) => v)
        .map(([k]) => k);
      if (parts.length) chips.push({ label: '已截断', value: parts.join(', ') });
    }
  }
  const arch = asString(meta.architecture);
  if (arch) chips.push({ label: '架构', value: arch.toUpperCase() });
  const params = asNumber(meta.parameters);
  if (params !== undefined) chips.push({ label: '参数量', value: formatParameters(params) });
  const bytes = asNumber(meta.bytes);
  if (bytes !== undefined) chips.push({ label: '文件大小', value: formatBytes(bytes) });
  const sourceFormat = asString(meta.source_format);
  if (sourceFormat) chips.push({ label: '原始格式', value: sourceFormat.toUpperCase() });
  if (isRecord(meta.counts)) {
    const train = asNumber(meta.counts.train) ?? 0;
    const val = asNumber(meta.counts.validation) ?? 0;
    const test = asNumber(meta.counts.test) ?? 0;
    chips.push({
      label: '样本划分',
      value: `训 ${formatNumber(train, 0)} / 验 ${formatNumber(val, 0)} / 测 ${formatNumber(test, 0)}`,
    });
  }
  if (isRecord(meta.metrics)) {
    const ppl = asNumber(meta.metrics.perplexity);
    const em = asNumber(meta.metrics.exact_match);
    if (ppl !== undefined) chips.push({ label: '困惑度', value: formatNumber(ppl, 3) });
    if (em !== undefined) chips.push({ label: '精确匹配率', value: `${(em * 100).toFixed(2)}%` });
  }

  if (!chips.length) return null;
  return (
    <div className="version-meta-row">
      {chips.map((chip) => (
        <span className="version-meta-chip" key={chip.label}>
          <span className="muted">{chip.label}</span>
          <strong className="mono">{chip.value}</strong>
        </span>
      ))}
    </div>
  );
}

function VersionLineagePanel({
  versionId,
  onSelectAsset,
  onOpenTask,
  onUnauthorized,
}: {
  versionId: string;
  onSelectAsset: (kind: AssetKind, assetId: string, versionId?: string) => void;
  onOpenTask: (taskId: string) => void;
  onUnauthorized: () => void;
}) {
  const [detail, setDetail] = useState<AssetVersionDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let obsolete = false;
    setLoading(true);
    setError('');
    api<AssetVersionDetail>(`/asset-versions/${versionId}`)
      .then((data) => {
        if (!obsolete) setDetail(data);
      })
      .catch((cause) => {
        if (obsolete) return;
        if (cause instanceof ApiError && cause.status === 401) {
          onUnauthorized();
          return;
        }
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!obsolete) setLoading(false);
      });
    return () => {
      obsolete = true;
    };
  }, [versionId, onUnauthorized]);

  if (loading) return <div className="lineage-panel muted text-sm">正在加载资产血缘关系…</div>;
  if (error) return <Alert type="error" showIcon title={error} style={{ marginTop: 8 }} />;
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

export function AssetsView({
  currentUserId,
  kind,
  initialAssetId,
  initialVersionId,
  onSelectAssetCrossKind,
  onLaunch,
  onOpenTask,
  onUnauthorized,
}: {
  currentUserId: string;
  kind: AssetKind;
  initialAssetId?: string;
  initialVersionId?: string;
  onSelectAssetCrossKind: (kind: AssetKind, assetId: string, versionId?: string) => void;
  onLaunch: (preset: LaunchPreset, origin?: AssetVersion) => void;
  onOpenTask: (taskId: string) => void;
  onUnauthorized: () => void;
}) {
  const { message } = AntdApp.useApp();
  const [assets, setAssets] = useState<AssetSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | undefined>(initialAssetId);
  const [detail, setDetail] = useState<AssetDetail | null>(null);
  const [expandedVersionId, setExpandedVersionId] = useState<string | undefined>(initialVersionId);
  const [treeView, setTreeView] = useState(true);
  const showTree = kind === 'model' && treeView;
  const [treeFocus, setTreeFocus] = useState(initialVersionId);
  const detailRequest = useRef(0);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [savingName, setSavingName] = useState(false);

  const [showUpload, setShowUpload] = useState(false);
  const [uploadName, setUploadName] = useState('');
  const [uploadAppendToCurrent, setUploadAppendToCurrent] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);

  const [promoteVersion, setPromoteVersion] = useState<AssetVersion | null>(null);
  const [promoteName, setPromoteName] = useState('');
  const [promoting, setPromoting] = useState(false);

  useEffect(() => {
    setSelectedId(initialAssetId);
    setExpandedVersionId(initialVersionId);
    setTreeFocus(initialVersionId);
    setTreeView(true);
    setDetail(null);
    setSearch('');
    setRenaming(false);
    setShowUpload(false);
    setError('');
  }, [kind, initialAssetId, initialVersionId]);

  const loadAssets = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const list: AssetSummary[] = [];
      for (let offset = 0; ; offset += 100) {
        const page = await api<AssetSummary[]>(`/assets?kind=${kind}&limit=100&offset=${offset}`);
        list.push(...page);
        if (page.length < 100) break;
      }
      setAssets(list);
      setSelectedId((current) => {
        if (current && list.some((a) => a.id === current)) return current;
        return list[0]?.id;
      });
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        onUnauthorized();
        return;
      }
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [kind, onUnauthorized]);

  useEffect(() => {
    if (!showTree) void loadAssets();
  }, [loadAssets, showTree]);

  const loadDetail = useCallback(
    async (assetId: string, focusId?: string) => {
      const ticket = ++detailRequest.current;
      try {
        const data = await api<AssetDetail>(`/assets/${assetId}?limit=100`);
        if (focusId && !data.versions.some((v) => v.id === focusId)) {
          const target = await api<AssetVersion>(`/asset-versions/${focusId}`);
          if (target.asset_id === assetId) data.versions.unshift(target);
        }
        if (ticket !== detailRequest.current) return;
        setDetail(data);
      } catch (cause) {
        if (ticket !== detailRequest.current) return;
        if (cause instanceof ApiError && cause.status === 401) {
          onUnauthorized();
          return;
        }
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [onUnauthorized],
  );

  useEffect(() => {
    if (!selectedId || showTree) {
      setDetail(null);
      return;
    }
    void loadDetail(selectedId, expandedVersionId);
    return () => {
      detailRequest.current++;
    };
  }, [selectedId, loadDetail, showTree]);

  useEffect(() => {
    if (expandedVersionId && detail && !showTree) {
      document.getElementById('version-' + expandedVersionId)?.scrollIntoView({ block: 'nearest' });
    }
  }, [detail, expandedVersionId, showTree]);

  const filteredAssets = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return assets;
    return assets.filter((a) => a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q));
  }, [assets, search]);

  async function handleRename(event: FormEvent) {
    event.preventDefault();
    if (!detail || !renameValue.trim()) return;
    setSavingName(true);
    setError('');
    try {
      const updated = await api<AssetSummary>(`/assets/${detail.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: renameValue.trim() }),
      });
      setDetail((prev) => (prev ? { ...prev, name: updated.name } : prev));
      setAssets((prev) => prev.map((a) => (a.id === updated.id ? { ...a, name: updated.name } : a)));
      setRenaming(false);
      message.success('资产名称已更新');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSavingName(false);
    }
  }

  async function handleUpload() {
    if (!uploadFile || kind === 'report') return;
    setUploading(true);
    setError('');
    try {
      const params = new URLSearchParams();
      if (uploadAppendToCurrent && detail) {
        params.set('collection_id', detail.id);
      } else if (uploadName.trim()) {
        params.set('name', uploadName.trim());
      } else {
        params.set('name', uploadFile.name.replace(/\.(jsonl|ndjson|parquet|tar\.gz|tgz)$/i, '').slice(0, 128));
      }
      const queryStr = params.toString() ? `?${params.toString()}` : '';
      let targetCollectionId: string;
      let newVersionId: string;
      if (kind === 'dataset') {
        const isParquet = uploadFile.name.toLowerCase().endsWith('.parquet');
        const res = await api<{ collection_id: string; asset_version_id: string }>(`/datasets${queryStr}`, {
          method: 'POST',
          headers: {
            'Content-Type': isParquet ? 'application/vnd.apache.parquet' : 'application/x-ndjson',
          },
          body: uploadFile,
        });
        targetCollectionId = res.collection_id;
        newVersionId = res.asset_version_id;
      } else {
        const res = await api<{ collection_id: string; asset_version_id: string }>(`/models${queryStr}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/gzip' },
          body: uploadFile,
        });
        targetCollectionId = res.collection_id;
        newVersionId = res.asset_version_id;
      }
      setShowUpload(false);
      setUploadFile(null);
      setUploadName('');
      message.success('新资产版本已上传并登记');
      if (showTree) {
        setTreeFocus(newVersionId);
        return;
      }
      await loadAssets();
      setSelectedId(targetCollectionId);
      setExpandedVersionId(newVersionId);
      await loadDetail(targetCollectionId);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        onUnauthorized();
        return;
      }
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setUploading(false);
    }
  }

  async function handlePromote() {
    if (!promoteVersion) return;
    setPromoting(true);
    setError('');
    try {
      const payload = promoteName.trim() ? { name: promoteName.trim() } : {};
      const promoted = await api<AssetVersion>(`/asset-versions/${promoteVersion.id}/promote`, post(payload));
      setPromoteVersion(null);
      setPromoteName('');
      message.success('检查点已提升为命名模型版本');
      if (showTree) {
        setTreeFocus(promoted.id);
        return;
      }
      await loadAssets();
      setSelectedId(promoted.asset_id);
      setExpandedVersionId(promoted.id);
      await loadDetail(promoted.asset_id);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        onUnauthorized();
        return;
      }
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPromoting(false);
    }
  }

  async function copyText(val: string, label: string) {
    try {
      await navigator.clipboard.writeText(val);
      message.success(`已复制${label}`);
    } catch {
      message.warning('复制失败');
    }
  }

  return (
    <div className="workspace">
      {showTree ? (
        <ModelTreeView
          currentUserId={currentUserId}
          initialAssetId={initialAssetId}
          initialVersionId={treeFocus}
          onOpenTask={onOpenTask}
          onLaunch={onLaunch}
          onUnauthorized={onUnauthorized}
          onUpload={() => {
            setUploadAppendToCurrent(false);
            setShowUpload(true);
          }}
          onList={(node) => {
            setSearch('');
            setSelectedId(node?.asset_id);
            setExpandedVersionId(node?.id);
            setTreeView(false);
          }}
          onPromote={(version) => {
            setPromoteVersion(version);
            setPromoteName(`${version.name}-step${version.step ?? version.version}`);
          }}
        />
      ) : (
        <>
          <aside className="sidebar" aria-label={`${ASSET_KIND_LABELS[kind]}列表`}>
            <div className="sidebar-top">
              <Title level={5} style={{ margin: 0 }}>
                {ASSET_KIND_LABELS[kind]}
              </Title>
              <Tag>{assets.length}</Tag>
            </div>

            {kind === 'model' && (
              <ModelViewSwitch
                tree={false}
                onChange={() => {
                  setTreeFocus(expandedVersionId ?? detail?.versions[0]?.id);
                  setTreeView(true);
                }}
              />
            )}

            {kind !== 'report' && (
              <OfficialExamples key={kind} kind={kind} onUnauthorized={onUnauthorized}
                onSelect={async ({ asset_id, id }) => {
                  setSearch('');
                  await loadAssets();
                  setSelectedId(asset_id);
                  setExpandedVersionId(id);
                  if (selectedId === asset_id) await loadDetail(asset_id, id);
                }} />
            )}

            {kind !== 'report' && (
              <Button
                icon={<UploadOutlined />}
                block
                onClick={() => {
                  setUploadAppendToCurrent(false);
                  setShowUpload(true);
                }}
              >
                {kind === 'dataset' ? '上传数据集' : '导入模型 (.tar.gz)'}
              </Button>
            )}

            {kind !== 'report' && (
              <Button
                block
                onClick={() => onLaunch({ mode: 'task', stage: kind === 'model' ? 'import-model' : 'import-dataset' })}
              >
                从 Hugging Face 导入
              </Button>
            )}

            {assets.length > 2 && (
              <Input.Search
                allowClear
                size="middle"
                placeholder={`筛选${ASSET_KIND_LABELS[kind]}…`}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            )}

            <div className="experiment-list">
              {loading && assets.length === 0 ? (
                <div className="sidebar-empty">
                  <Text type="secondary">正在加载…</Text>
                </div>
              ) : assets.length === 0 ? (
                <div className="sidebar-empty">
                  暂无{ASSET_KIND_LABELS[kind]}
                </div>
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
                    onClick={() => {
                      setSelectedId(item.id);
                      setExpandedVersionId(undefined);
                      setRenaming(false);
                    }}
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

          <main className="main-content">
            <div key={detail?.id} className="experiment-view asset-detail">
              {error && <Alert type="error" showIcon title={error} />}

              {detail ? (
                <>
                  <Card>
                    <div className="asset-detail-header">
                      <div className="asset-header-main">
                        {renaming ? (
                          <form className="rename-form" onSubmit={handleRename}>
                            <Input
                              autoFocus
                              maxLength={128}
                              value={renameValue}
                              disabled={savingName}
                              onChange={(e) => setRenameValue(e.target.value)}
                              style={{ width: 280 }}
                            />
                            <Button type="primary" htmlType="submit" loading={savingName}>
                              保存
                            </Button>
                            <Button onClick={() => setRenaming(false)}>取消</Button>
                          </form>
                        ) : (
                          <Space align="center" wrap>
                            <Title level={3} style={{ margin: 0 }}>
                              {detail.name}
                            </Title>
                            <Tag color={detail.kind === 'model' ? 'blue' : detail.kind === 'dataset' ? 'green' : 'default'}>{ASSET_KIND_LABELS[detail.kind]}</Tag>
                            {detail.owner_id === currentUserId && (
                              <Button
                                type="text"
                                size="small"
                                icon={<EditOutlined />}
                                onClick={() => {
                                  setRenameValue(detail.name);
                                  setRenaming(true);
                                }}
                              >
                                重命名
                              </Button>
                            )}
                          </Space>
                        )}

                        <details className="provenance-details">
                          <summary>共 {detail.versions.length} 个版本，查看资产 ID</summary>
                          <Text code>{detail.id}</Text>
                          <Button type="text" size="small" aria-label="复制资产 ID" icon={<CopyOutlined />}
                            onClick={() => copyText(detail.id, '资产 ID')} />
                        </details>
                      </div>

                      <Space wrap>
                        {kind !== 'report' && (
                          <Button
                            icon={<UploadOutlined />}
                            onClick={() => {
                              setUploadAppendToCurrent(true);
                              setShowUpload(true);
                            }}
                          >
                            上传新版本
                          </Button>
                        )}
                        <Button icon={<ReloadOutlined />} onClick={() => void loadDetail(detail.id)}>
                          刷新
                        </Button>
                      </Space>
                    </div>
                  </Card>

                  <section className="version-list" aria-label="资产版本列表">
                    {detail.versions.map((version) => {
                      const fmt = ASSET_FORMAT_META[version.format] ?? {
                        label: version.format,
                        tone: 'neutral' as const,
                      };
                      const isLineageOpen = expandedVersionId === version.id;

                      return (
                        <Card
                          key={version.id}
                          id={'version-' + version.id}
                          className={version.format === 'checkpoint' ? 'version-checkpoint-card' : undefined}
                          size="small"
                        >
                          <div className="version-card">
                            <div className="version-card-head">
                              <Space wrap size={8}>
                                <span className="version-tag">v{version.version}</span>
                                <Tag color={FORMAT_TAG_COLOR[version.format] ?? 'default'}>{fmt.label}</Tag>
                                {version.step !== null && version.step !== undefined && (
                                  <Tag color="processing">第 {version.step} 步</Tag>
                                )}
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
                                  onClick={() => copyText(version.id, '版本 ID')}
                                />
                              </details>
                            </div>

                            <VersionMetadataChips version={version} />

                            <div className="version-actions-bar">
                              {kind === 'model' && (
                                <Button
                                  size="small"
                                  icon={<BranchesOutlined />}
                                  onClick={() => {
                                    setTreeFocus(version.id);
                                    setTreeView(true);
                                  }}
                                >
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
                                    <Button
                                      size="small"
                                      icon={<StarOutlined />}
                                      onClick={() => {
                                        setPromoteVersion(version);
                                        setPromoteName(`${detail.name}-step${version.step ?? version.version}`);
                                      }}
                                    >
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
                                        stage: isRecord(version.metadata?.source) && version.metadata.source.provider === 'traincloud'
                                          ? (Array.isArray(version.metadata.fields) && version.metadata.fields.includes('completion')
                                            ? 'sft' : 'continue-pretrain')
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

                              {(version.format === 'model' ||
                                version.format === 'checkpoint' ||
                                version.format === 'report') && (
                                <Button
                                  size="small"
                                  icon={<DownloadOutlined />}
                                  href={downloadUrl(`/asset-versions/${version.id}/download`)}
                                >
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
                                onClick={() => setExpandedVersionId(isLineageOpen ? undefined : version.id)}
                              >
                                {isLineageOpen ? '收起血缘关系' : '查看血缘关系'}
                              </Button>
                            </div>

                            {isLineageOpen && (
                              <VersionLineagePanel
                                versionId={version.id}
                                onSelectAsset={onSelectAssetCrossKind}
                                onOpenTask={onOpenTask}
                                onUnauthorized={onUnauthorized}
                              />
                            )}
                          </div>
                        </Card>
                      );
                    })}
                  </section>
                </>
              ) : loading ? (
                <Card style={{ minHeight: 240 }}>
                  <Text type="secondary">正在加载{ASSET_KIND_LABELS[kind]}详情…</Text>
                </Card>
              ) : (
                <Card className="hero-empty-card" style={{ margin: '24px auto' }}>
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description={
                      <Space direction="vertical" size={4}>
                        <Title level={4} style={{ margin: 0 }}>
                          {ASSET_KIND_LABELS[kind]}管理
                        </Title>
                        <Text type="secondary">{KIND_DESCRIPTIONS[kind]}</Text>
                      </Space>
                    }
                  >
                    <Space>
                      {kind !== 'report' && (
                        <Button
                          type="primary"
                          icon={<UploadOutlined />}
                          onClick={() => {
                            setUploadAppendToCurrent(false);
                            setShowUpload(true);
                          }}
                        >
                          {kind === 'dataset' ? '上传第一个数据集' : '导入模型包'}
                        </Button>
                      )}
                      <Button onClick={() => onLaunch({ mode: 'pipeline' })}>使用七阶段流水线模板</Button>
                    </Space>
                  </Empty>
                </Card>
              )}
            </div>
          </main>
        </>
      )}

      <Modal
        open={showUpload && kind !== 'report'}
        title={kind === 'dataset' ? '上传数据集资产' : '导入 Hugging Face 模型 (.tar.gz)'}
        okText="确认上传"
        cancelText="取消"
        confirmLoading={uploading}
        okButtonProps={{ disabled: !uploadFile }}
        onOk={() => void handleUpload()}
        onCancel={() => setShowUpload(false)}
      >
        <Space direction="vertical" size={14} style={{ width: '100%', marginTop: 8 }}>
          {detail && (
            <Checkbox checked={uploadAppendToCurrent} onChange={(e) => setUploadAppendToCurrent(e.target.checked)}>
              追加为当前资产「{detail.name}」的新版本
            </Checkbox>
          )}

          {!uploadAppendToCurrent && (
            <div>
              <Text strong style={{ display: 'block', marginBottom: 6 }}>
                资产名称（可选，默认使用文件名）
              </Text>
              <Input
                maxLength={128}
                aria-label="资产名称"
                placeholder={kind === 'dataset' ? '例如：英文微调指令集' : '例如：GPT2-14M 基础权重'}
                value={uploadName}
                onChange={(e) => setUploadName(e.target.value)}
              />
            </div>
          )}

          <div>
            <Text strong style={{ display: 'block', marginBottom: 6 }}>
              {kind === 'dataset' ? '选择文件 (.jsonl / .ndjson / .parquet)' : '选择模型包 (.tar.gz / .tgz)'}
            </Text>
            <input
              type="file"
              aria-label="选择上传文件"
              accept={kind === 'dataset' ? '.jsonl,.ndjson,.parquet' : '.tar.gz,.tgz'}
              disabled={uploading}
              onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
            />
          </div>
        </Space>
      </Modal>
      <Modal
        open={Boolean(promoteVersion)}
        title="提升检查点为命名模型"
        okText="确认提升"
        cancelText="取消"
        confirmLoading={promoting}
        onOk={() => void handlePromote()}
        onCancel={() => setPromoteVersion(null)}
      >
        <Space direction="vertical" size={12} style={{ width: '100%', marginTop: 8 }}>
          <Text type="secondary">将引用原检查点快照登记为独立模型版本，不复制大文件，且保留原检查点与血缘关系。</Text>
          <div>
            <Text strong style={{ display: 'block', marginBottom: 6 }}>
              新模型名称
            </Text>
            <Input
              maxLength={128}
              placeholder="例如：gpt2-sft-v1"
              value={promoteName}
              onChange={(e) => setPromoteName(e.target.value)}
            />
          </div>
        </Space>
      </Modal>
    </div>
  );
}
