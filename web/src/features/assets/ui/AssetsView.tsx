import { lazy, Suspense, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, App as AntdApp, Button, Card, Empty, Input, Space, Tag, Typography } from 'antd';
import { CopyOutlined, EditOutlined, ReloadOutlined, UploadOutlined } from '@ant-design/icons';
import {
  ASSET_KIND_LABELS,
  type AssetKind,
  type AssetVersion,
  type LaunchPreset,
} from '@/shared/domain/types';
import { useCopyText } from '@/shared/hooks/useCopyText';
import { DatasetUpload, useDatasetUploads } from '@/shared/ui/DatasetUpload';
import {
  assetKeys,
  useAssetDetail,
  useAssetsList,
  usePrefetchAssetDetail,
  usePromoteCheckpoint,
  useRenameAsset,
  useUploadAsset,
} from '../api/assetsApi';
import { AssetListSidebar } from './AssetListSidebar';
import { PromoteCheckpointModal, UploadAssetModal } from './AssetModals';
import { AssetVersionCard } from './AssetVersionCard';

const ModelTreeView = lazy(() => import('./ModelTreeView').then(m => ({ default: m.ModelTreeView })));

const { Title, Text } = Typography;

const KIND_DESCRIPTIONS: Record<AssetKind, string> = {
  model: '导入模型包，或从训练任务生成模型和检查点。',
  dataset: '上传数据后，选择一个版本进行清洗和划分。',
  report: '评估完成后，可在这里下载报告、查看模型和测试集来源。',
};

type AssetDialog =
  | { type: 'closed' }
  | { type: 'upload'; appendToCurrent: boolean }
  | { type: 'promote'; version: AssetVersion; initialName: string };

export function AssetsView({
  currentUserId,
  kind,
  initialAssetId,
  initialVersionId,
  onSelectAssetCrossKind,
  onLaunch,
  onOpenTask,
}: {
  currentUserId: string;
  kind: AssetKind;
  initialAssetId?: string;
  initialVersionId?: string;
  onSelectAssetCrossKind: (kind: AssetKind, assetId: string, versionId?: string) => void;
  onLaunch: (preset: LaunchPreset, origin?: AssetVersion) => void;
  onOpenTask: (taskId: string) => void;
}) {
  const { message } = AntdApp.useApp();
  const queryClient = useQueryClient();
  const copyText = useCopyText();

  const [selectedId, setSelectedId] = useState<string | undefined>(initialAssetId);
  const [expandedVersionId, setExpandedVersionId] = useState<string | undefined>(initialVersionId);
  const [treeView, setTreeView] = useState(true);
  const [treeFocus, setTreeFocus] = useState(initialVersionId);
  const [search, setSearch] = useState('');
  const [actionError, setActionError] = useState('');
  const [renameDraft, setRenameDraft] = useState<string | null>(null);
  const [dialog, setDialog] = useState<AssetDialog>({ type: 'closed' });

  const showTree = kind === 'model' && treeView;

  const {
    data: assets = [],
    isLoading: loadingList,
    error: listError,
  } = useAssetsList(kind, !showTree);

  const effectiveSelectedId = useMemo(() => {
    if (selectedId && assets.some((a) => a.id === selectedId)) return selectedId;
    return assets[0]?.id;
  }, [selectedId, assets]);

  const {
    data: detail = null,
    isLoading: loadingDetail,
    error: detailError,
    refetch: refetchDetail,
  } = useAssetDetail(effectiveSelectedId, expandedVersionId, !showTree);

  const renameMutation = useRenameAsset();
  const uploadMutation = useUploadAsset();
  const pending = useDatasetUploads(kind === 'dataset');
  const promoteMutation = usePromoteCheckpoint();
  const prefetchAsset = usePrefetchAssetDetail();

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

  const error =
    actionError ||
    (listError instanceof Error ? listError.message : '') ||
    (detailError instanceof Error ? detailError.message : '');
  const loading = loadingList || loadingDetail;

  async function handleRename(event: FormEvent) {
    event.preventDefault();
    if (!detail || !renameDraft?.trim()) return;
    setActionError('');
    try {
      await renameMutation.mutateAsync({ assetId: detail.id, name: renameDraft.trim() });
      setRenameDraft(null);
      message.success('资产名称已更新');
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  async function handleUpload({
    file,
    name,
    appendToCurrent,
  }: {
    file: File;
    name: string;
    appendToCurrent: boolean;
  }) {
    if (kind !== 'model') return;
    setActionError('');
    try {
      const res = await uploadMutation.mutateAsync({
        file,
        name,
        collectionId: appendToCurrent && detail ? detail.id : undefined,
      });
      setDialog({ type: 'closed' });
      message.success('新资产版本已上传并登记');
      if (showTree) {
        setTreeFocus(res.version_id);
        return;
      }
      setSelectedId(res.asset_id);
      setExpandedVersionId(res.version_id);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  async function handlePromote(versionId: string, name: string) {
    setActionError('');
    try {
      const promoted = await promoteMutation.mutateAsync({ versionId, name });
      setDialog({ type: 'closed' });
      message.success('检查点已提升为命名模型版本');
      if (showTree) {
        setTreeFocus(promoted.id);
        return;
      }
      setSelectedId(promoted.asset_id);
      setExpandedVersionId(promoted.id);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return (
    <div className="workspace">
      {showTree ? (
        <Suspense
          fallback={
            <div role="status" className="route-skeleton" aria-label="正在加载模型分支图">
              <div className="route-skeleton-head">
                <div className="tc-skel tc-skel-title" />
                <div className="tc-skel tc-skel-btn" />
              </div>
              <div className="tc-skel tc-skel-panel" style={{ minHeight: 360 }} />
            </div>
          }
        >
          <ModelTreeView
            key={`${initialAssetId ?? ''}:${treeFocus ?? ''}`}
            currentUserId={currentUserId}
            initialAssetId={initialAssetId}
            initialVersionId={treeFocus}
            onOpenTask={onOpenTask}
            onLaunch={onLaunch}
            onUpload={() => setDialog({ type: 'upload', appendToCurrent: false })}
            onList={(node) => {
              setSearch('');
              setSelectedId(node?.asset_id);
              setExpandedVersionId(node?.id);
              setTreeView(false);
            }}
            onPromote={(version) =>
              setDialog({
                type: 'promote',
                version,
                initialName: `${version.name}-step${version.step ?? version.version}`,
              })
            }
          />
        </Suspense>
      ) : (
        <>
          <AssetListSidebar
            kind={kind}
            assets={assets}
            filteredAssets={filteredAssets}
            selectedId={effectiveSelectedId}
            search={search}
            loading={loadingList}
            onSearchChange={setSearch}
            onSelectAsset={(id) => {
              setSelectedId(id);
              setExpandedVersionId(undefined);
              setRenameDraft(null);
            }}
            onPrefetchAsset={prefetchAsset}
            onOpenTree={() => {
              setTreeFocus(expandedVersionId ?? detail?.versions[0]?.id);
              setTreeView(true);
            }}
            onOpenUpload={() => setDialog({ type: 'upload', appendToCurrent: false })}
            onSelectExample={async ({ asset_id, id }) => {
              setSearch('');
              await queryClient.invalidateQueries({ queryKey: assetKeys.all });
              setSelectedId(asset_id);
              setExpandedVersionId(id);
            }}
            onLaunch={onLaunch}
          />

          <main className="main-content">
            <div className="experiment-view asset-detail">
              {error && <Alert type="error" showIcon title={error} />}
              {kind === 'dataset' && !!pending.data?.uploads?.length && <Alert showIcon type="info"
                title={`有 ${pending.data.uploads.length} 个未完成的数据集上传`}
                action={<Button onClick={()=>setDialog({type:'upload',appendToCurrent:false})}>查看并续传</Button>}/>}

              {detail ? (
                <>
                  <Card>
                    <div className="asset-detail-header">
                      <div className="asset-header-main">
                        {renameDraft !== null ? (
                          <form className="rename-form" onSubmit={handleRename}>
                            <Input
                              autoFocus
                              maxLength={128}
                              value={renameDraft}
                              disabled={renameMutation.isPending}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              style={{ width: 280 }}
                            />
                            <Button type="primary" htmlType="submit" loading={renameMutation.isPending}>
                              保存
                            </Button>
                            <Button onClick={() => setRenameDraft(null)}>取消</Button>
                          </form>
                        ) : (
                          <Space align="center" wrap>
                            <Title level={3} style={{ margin: 0 }}>
                              {detail.name}
                            </Title>
                            <Tag color={detail.kind === 'model' ? 'blue' : detail.kind === 'dataset' ? 'green' : 'default'}>
                              {ASSET_KIND_LABELS[detail.kind]}
                            </Tag>
                            {detail.owner_id === currentUserId && (
                              <Button
                                type="text"
                                size="small"
                                icon={<EditOutlined />}
                                onClick={() => setRenameDraft(detail.name)}
                              >
                                重命名
                              </Button>
                            )}
                          </Space>
                        )}

                        <details className="provenance-details">
                          <summary>共 {detail.versions.length} 个版本，查看资产 ID</summary>
                          <Text code>{detail.id}</Text>
                          <Button
                            type="text"
                            size="small"
                            aria-label="复制资产 ID"
                            icon={<CopyOutlined />}
                            onClick={() => void copyText(detail.id, '资产 ID')}
                          />
                        </details>
                      </div>

                      <Space wrap>
                        {kind !== 'report' && (
                          <Button
                            icon={<UploadOutlined />}
                            onClick={() => setDialog({ type: 'upload', appendToCurrent: true })}
                          >
                            上传新版本
                          </Button>
                        )}
                        <Button icon={<ReloadOutlined />} onClick={() => void refetchDetail()}>
                          刷新
                        </Button>
                      </Space>
                    </div>
                  </Card>

                  <section className="version-list" aria-label="资产版本列表">
                    {detail.versions.map((version) => (
                      <AssetVersionCard
                        key={version.id}
                        kind={kind}
                        detail={detail}
                        version={version}
                        currentUserId={currentUserId}
                        isLineageOpen={expandedVersionId === version.id}
                        onCopy={(id, label) => void copyText(id, label)}
                        onFocusTree={(id) => {
                          setTreeFocus(id);
                          setTreeView(true);
                        }}
                        onLaunch={onLaunch}
                        onPromote={(ver) =>
                          setDialog({
                            type: 'promote',
                            version: ver,
                            initialName: `${detail.name}-step${ver.step ?? ver.version}`,
                          })
                        }
                        onOpenTask={onOpenTask}
                        onToggleLineage={(id) => setExpandedVersionId((curr) => (curr === id ? undefined : id))}
                        onSelectAssetCrossKind={onSelectAssetCrossKind}
                      />
                    ))}
                  </section>
                </>
              ) : loading ? (
                <Card className="detail-skeleton-card" role="status" aria-label={`正在加载${ASSET_KIND_LABELS[kind]}详情`}>
                  <div className="tc-skel-stack">
                    <div className="tc-skel-row">
                      <div className="tc-skel tc-skel-title" />
                      <div className="tc-skel tc-skel-pill" />
                    </div>
                    <div className="tc-skel tc-skel-line short" />
                    <div className="tc-skel tc-skel-block" />
                  </div>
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
                          onClick={() => setDialog({ type: 'upload', appendToCurrent: false })}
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

      {dialog.type === 'upload' && kind === 'dataset' && (
        <DatasetUpload asset={detail?.owner_id === currentUserId ? detail : undefined}
          initialAppend={dialog.appendToCurrent} close={()=>setDialog({type:'closed'})}
          done={res=>{
            setDialog({type:'closed'});
            setSearch('');
            setActionError('');
            setSelectedId(res.asset_id);
            setExpandedVersionId(res.version_id);
            message.success('个人数据集已上传并登记');
          }}/>
      )}
      {dialog.type === 'upload' && kind === 'model' && (
        <UploadAssetModal
          currentAsset={detail}
          initialAppend={dialog.appendToCurrent}
          submitting={uploadMutation.isPending}
          onClose={() => setDialog({ type: 'closed' })}
          onSubmit={handleUpload}
        />
      )}

      {dialog.type === 'promote' && (
        <PromoteCheckpointModal
          version={dialog.version}
          initialName={dialog.initialName}
          submitting={promoteMutation.isPending}
          onClose={() => setDialog({ type: 'closed' })}
          onSubmit={handlePromote}
        />
      )}
    </div>
  );
}
