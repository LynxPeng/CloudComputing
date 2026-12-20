import { useEffect, useMemo, useState } from 'react';
import { Alert, Button, Empty, Input, Segmented, Select, Spin, Tooltip } from 'antd';
import {
  ApartmentOutlined,
  ArrowLeftOutlined,
  BranchesOutlined,
  DownloadOutlined,
  ExperimentOutlined,
  FileTextOutlined,
  InfoCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  RetweetOutlined,
  SearchOutlined,
  StarOutlined,
  UnorderedListOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import { api, ApiError } from '../api';
import { OfficialExamples } from './OfficialExamples';
import { downloadUrl } from '../portal';
import { type ModelNode, type ModelTreeData, type ModelFamily } from '../modelTree';
import {
  formatDateTime,
  formatParameters,
  stageMeta,
  STATUS_META,
  type AssetVersion,
  type AssetDetail,
  type LaunchPreset,
} from '../types';
import { ModelTreeCanvas, MODE_LABELS, nodeLabel } from './ModelTreeCanvas';
import '../modelTree.css';

type TreeActions = {
  currentUserId: string;
  onList: (node?: ModelNode) => void;
  onLaunch: (preset: LaunchPreset, origin?: AssetVersion) => void;
  onOpenTask: (id: string) => void;
  onPromote: (version: AssetVersion) => void;
};

type Props = TreeActions & {
  initialAssetId?: string;
  initialVersionId?: string;
  onUpload: () => void;
  onUnauthorized: () => void;
};

export function ModelViewSwitch({ tree, onChange }: { tree: boolean; onChange: () => void }) {
  return (
    <Segmented
      block
      value={tree ? 'tree' : 'assets'}
      onChange={onChange}
      options={[
        { value: 'tree', label: '分支图', icon: <BranchesOutlined /> },
        { value: 'assets', label: '资产列表', icon: <UnorderedListOutlined /> },
      ]}
    />
  );
}

function familyTitle(family: ModelFamily) {
  return family.name + (family.version > 1 ? ` · v${family.version}` : '');
}

function versionTitle(node: ModelNode) {
  if (node.relation === 'promotion') return `${node.name} · v${node.version} · 命名模型`;
  return `${node.name} · v${node.version} · ${nodeLabel(node)}`;
}

function Selection({
  node,
  nodes,
  select,
  currentUserId,
  onLaunch,
  onList,
  onOpenTask,
  onPromote,
}: TreeActions & {
  node: ModelNode;
  nodes: ModelNode[];
  select: (id: string) => void;
}) {
  const version: AssetVersion = { ...node, metadata: {}, kind: 'model' };
  const isCheckpoint = node.format === 'checkpoint';
  const isConfig = node.format === 'model_config';
  const source = useMemo(() => {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    let first = node;
    while (first.parent_id && (first.relation === 'step' || first.relation === 'finish')) {
      const prev = byId.get(first.parent_id);
      if (!prev) break;
      first = prev;
    }
    return first.parent_id ? byId.get(first.parent_id) : undefined;
  }, [nodes, node]);
  const stage = node.source_stage && stageMeta(node.source_stage).label;
  const promotion = node.relation === 'promotion';
  return (
    <section className="mt-details" aria-label="选中版本">
      <div key={node.id} className="mt-info">
        <div className="mt-name">
          <strong>{node.name}</strong>
          <span className="mt-version">v{node.version}</span>
          {isCheckpoint ? (
            <Tooltip title="在优化器更新后保存权重、优化器动量、调度器、随机状态和步数。不含尚未提交的累积梯度。">
              <span className="mt-checkpoint-info" tabIndex={0}>
                检查点 · 第 {node.step}
                {node.source_total_steps ? ` / ${node.source_total_steps}` : ''} 步 <InfoCircleOutlined />
              </span>
            </Tooltip>
          ) : (
            <span>{promotion ? '命名模型' : nodeLabel(node)}</span>
          )}
          {node.source_status && (
            <span className={`mt-status mt-${STATUS_META[node.source_status].tone}`}>
              {STATUS_META[node.source_status].label}
            </span>
          )}
        </div>
        <div className="mt-facts">
          {node.start_mode && <span>{MODE_LABELS[node.start_mode]}</span>}
          {stage && !promotion && (
            <span>
              {stage}
              {node.training_method === 'full' && ' · 全量训练'}
            </span>
          )}
          {node.source_attempt != null && node.source_attempt > 1 && <span>第 {node.source_attempt} 次执行</span>}
          {node.source_run_id && <span>{node.experiment_name || '独立任务'}</span>}
          <time>{formatDateTime(node.created_at)}</time>
        </div>
      </div>
      {source && (
        <div className="mt-source">
          <button type="button" onClick={() => select(source.id)}>
            <ArrowLeftOutlined /> {promotion ? '原检查点' : '训练起点'}　{versionTitle(source)}
          </button>
          {node.start_mode === 'resume' && <span>沿用权重、优化器动量、调度器、随机状态与步数</span>}
          {node.start_mode === 'weights' && <span>继承模型权重，重新初始化优化器和步数</span>}
          {promotion && <span>与原检查点共用权重</span>}
        </div>
      )}
      <div className="mt-actions">
        <Button
          type="primary"
          icon={<BranchesOutlined />}
          onClick={() =>
            onLaunch(
              {
                mode: 'task',
                stage: isConfig ? 'pretrain' : 'sft',
                forkMode: 'weights',
                inputs: { model: node.id },
              },
              version,
            )
          }
        >
          {isConfig ? '发起预训练' : '仅加载权重训练'}
        </Button>
        {isCheckpoint && (
          <Tooltip
            title={
              node.can_full_resume
                ? '沿用原数据、配置与训练状态'
                : node.step != null && node.source_total_steps != null && node.step >= node.source_total_steps
                  ? '原训练计划已完成'
                  : '缺少原训练输入或剩余步数'
            }
          >
            <Button
              icon={<RetweetOutlined />}
              disabled={!node.can_full_resume}
              onClick={() =>
                onLaunch(
                  {
                    mode: 'task',
                    forkMode: 'resume',
                    resumeCheckpoint: version,
                  },
                  version,
                )
              }
            >
              断点续训
            </Button>
          </Tooltip>
        )}
        {isCheckpoint && currentUserId === node.owner_id && (
          <Button icon={<StarOutlined />} onClick={() => onPromote(version)}>
            提升为命名模型
          </Button>
        )}
        {!isConfig && (
          <Button
            icon={<ExperimentOutlined />}
            onClick={() => onLaunch({ mode: 'task', stage: 'evaluate', inputs: { model: node.id } }, version)}
          >
            评估
          </Button>
        )}
        {!isConfig && (
          <Button icon={<DownloadOutlined />} href={downloadUrl(`/asset-versions/${node.id}/download`)}>
            下载
          </Button>
        )}
        {node.source_run_id && (
          <Button type="text" icon={<FileTextOutlined />} onClick={() => onOpenTask(node.source_run_id!)}>
            查看任务
          </Button>
        )}
        <Button type="text" onClick={() => onList(node)}>
          版本详情
        </Button>
      </div>
    </section>
  );
}

export function ModelTreeView({ initialAssetId, initialVersionId, onUpload, onUnauthorized, ...actions }: Props) {
  const [tree, setTree] = useState<ModelTreeData | null>(null);
  const [focus, setFocus] = useState(initialVersionId);
  const [target, setTarget] = useState(initialVersionId);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    setFocus(initialVersionId);
    setTarget(initialVersionId);
  }, [initialVersionId, initialAssetId]);

  useEffect(() => {
    const abort = new AbortController();
    const options = { signal: abort.signal };
    let pinned = target;
    let fetching = false;
    async function load(silent = false) {
      if (fetching || (silent && document.hidden)) return;
      fetching = true;
      if (!silent) setLoading(true);
      try {
        if (!pinned && initialAssetId) {
          const asset = await api<AssetDetail>(`/assets/${initialAssetId}?limit=1`, options);
          pinned = asset.versions[0]?.id;
        }
        const data = await api<ModelTreeData>('/model-lineage' + (pinned ? `?version_id=${pinned}` : ''), options);
        if (abort.signal.aborted) return;
        const family = data.families.find((f) => f.root_id === data.root_id);
        pinned = pinned ?? family?.latest_id;
        setTree(data);
        setFocus((current) => (data.nodes.some((n) => n.id === current) ? current : pinned));
        setError('');
      } catch (cause) {
        if (abort.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) return onUnauthorized();
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        fetching = false;
        if (!abort.signal.aborted) setLoading(false);
      }
    }
    void load();
    const interval = window.setInterval(() => void load(true), 20000);
    return () => {
      abort.abort();
      window.clearInterval(interval);
    };
  }, [target, initialAssetId, refresh, onUnauthorized]);

  const family = tree?.families.find((f) => f.root_id === tree.root_id);
  const selected = tree?.nodes.find((n) => n.id === focus);
  const options = useMemo(
    () =>
      tree?.nodes.map((node) => ({
        value: node.id,
        label: versionTitle(node),
        search: [
          versionTitle(node),
          node.experiment_name,
          node.id,
          node.source_run_id,
          node.source_stage && stageMeta(node.source_stage).label,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase(),
      })),
    [tree],
  );
  const filtered = (tree?.families ?? []).filter((f) =>
    [f.name, f.architecture, ...f.asset_names].some((name) =>
      name?.toLowerCase().includes(search.trim().toLowerCase()),
    ),
  );
  const selectFamily = (item: ModelFamily) => {
    setTarget(item.latest_id);
    setFocus(item.latest_id);
  };
  return (
    <>
      <aside className="sidebar mt-sidebar" aria-label="模型系列">
        <div className="sidebar-top">
          <h2>模型与检查点</h2>
        </div>
        <ModelViewSwitch tree onChange={() => actions.onList(selected)} />
        <OfficialExamples kind="model" onUnauthorized={onUnauthorized} onSelect={({ id }) => {
          setSearch('');
          setFocus(id);
          setTarget(id);
          setRefresh((value) => value + 1);
        }} />
        <div className="mt-import">
          <Button icon={<UploadOutlined />} onClick={onUpload}>
            导入模型
          </Button>
          <Button icon={<PlusOutlined />} onClick={() => actions.onLaunch({ mode: 'task', stage: 'import-model' })}>
            Hugging Face
          </Button>
        </div>
        <Input
          allowClear
          prefix={<SearchOutlined />}
          placeholder="查找系列或模型"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="mt-list-title">
          模型系列 <span>{filtered.length}</span>
        </div>
        <div className="experiment-list">
          {filtered.map((f) => (
            <button
              type="button"
              key={f.root_id}
              className={`experiment-item ${f.root_id === tree?.root_id ? 'selected' : ''}`}
              aria-pressed={f.root_id === tree?.root_id}
              onClick={() => selectFamily(f)}
            >
              <strong className="experiment-name">{familyTitle(f)}</strong>
              <div className="experiment-meta">
                <span>
                  {f.branch_count} 条分支 · {f.checkpoint_count} 个检查点
                </span>
                <time>{formatDateTime(f.updated_at)}</time>
              </div>
            </button>
          ))}
          {!loading && !filtered.length && <div className="sidebar-empty">{search ? '未找到匹配项' : '暂无模型'}</div>}
        </div>
      </aside>
      <main className="main-content mt-main">
        {error && (
          <Alert
            type="error"
            title={error}
            showIcon
            action={
              <Button size="small" onClick={() => setRefresh((n) => n + 1)}>
                重试
              </Button>
            }
          />
        )}
        {tree && family && selected ? (
          <>
            <header className="mt-header">
              <div className="mt-title">
                <h2>
                  <ApartmentOutlined /> {familyTitle(family)}
                </h2>
                <div>
                  {[
                    family.architecture?.toUpperCase(),
                    family.parameters && formatParameters(family.parameters) + ' 参数',
                    family.branch_count + ' 条分支',
                    family.checkpoint_count + ' 个检查点',
                  ]
                    .filter(Boolean)
                    .join('　·　')}
                </div>
              </div>
              <div className="mt-jump">
                <Select
                  showSearch={{
                    filterOption: (input, option) => Boolean(option?.search.includes(input.toLowerCase().trim())),
                  }}
                  aria-label="定位版本"
                  placeholder="定位检查点或模型"
                  value={null}
                  suffix={<SearchOutlined />}
                  onSelect={(id) => {
                    if (id) setFocus(id);
                  }}
                  options={options}
                  popupMatchSelectWidth={false}
                />
                <Button
                  icon={<ReloadOutlined spin={loading} />}
                  aria-label="刷新分支图"
                  onClick={() => {
                    setTarget(selected.id);
                    setRefresh((n) => n + 1);
                  }}
                />
              </div>
            </header>
            <ModelTreeCanvas
              key={family.root_id}
              nodes={tree.nodes}
              rootId={family.root_id}
              selected={selected.id}
              onSelect={setFocus}
            />
            <Selection {...actions} node={selected} nodes={tree.nodes} select={setFocus} />
          </>
        ) : loading ? (
          <div className="mt-placeholder">
            <Spin size="large" />
          </div>
        ) : (
          !error && (
            <Empty className="mt-placeholder" description="暂无模型系列">
              <Button type="primary" onClick={onUpload}>
                导入模型
              </Button>
            </Empty>
          )
        )}
      </main>
    </>
  );
}
