import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AimOutlined, CompressOutlined, ExpandOutlined, MinusOutlined, PlusOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';
import { stageMeta } from '@/shared/domain/stages';
import { formatDateTime } from '@/shared/domain/types';
import { motionAllowed } from '@/shared/lib/motion';
import {
  adjacentNode,
  ancestorIds,
  layoutTree,
  visibleTree,
  VIEWPORT_THRESHOLD,
  type ModelNode,
  type StartMode,
} from '../model/modelTree';

export const MODE_LABELS: Record<StartMode, string> = {
  initialize: '随机初始化',
  weights: '仅加载权重',
  resume: '断点续训',
  unknown: '来源未记录',
};

function stageName(node: ModelNode) {
  if (node.source_stage === 'continue-pretrain') return '继续预训练';
  return node.source_stage ? stageMeta(node.source_stage).short : '';
}

export function nodeLabel(node: ModelNode) {
  if (node.relation === 'promotion') return node.name;
  if (node.format === 'checkpoint') return `第 ${node.step} 步`;
  if (node.format === 'model_config') return '模型配置';
  if (node.example_id) return '官方示例';
  if (node.relation === 'root') return node.repo_id ? 'Hub 模型' : '导入模型';
  return node.source_stage ? stageName(node) + '模型' : '模型';
}

function heading(node: ModelNode) {
  if (node.relation === 'promotion') return '命名模型';
  if (node.relation === 'root' || node.relation === 'step' || node.relation === 'finish') return '';
  const stage = stageName(node);
  if (node.relation === 'initialize') return stage + ' · 初始化';
  if (node.relation === 'resume') return '断点续训';
  if (node.relation === 'weights') return stage + '·仅权重';
  return '来源未记录';
}

function tone(node: ModelNode) {
  if (node.relation === 'promotion') return 'promotion';
  return node.start_mode ?? node.relation;
}

type Props = {
  nodes: ModelNode[];
  rootId: string;
  selected: string;
  onSelect: (id: string) => void;
};

export function ModelTreeCanvas({ nodes, rootId, selected, onSelect }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const keyboardFocus = useRef(false);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [scroll, setScroll] = useState({ left: 0, top: 0 });
  const [zoom, setZoom] = useState<number | null>(null);
  const [hovered, setHovered] = useState('');
  const [compact, setCompact] = useState(true);
  const [expanded, setExpanded] = useState(new Set<string>());
  const dense = size.height < 460;
  const layout = useMemo(
    () => layoutTree(nodes, rootId, { selected, compact, expanded, dense }),
    [nodes, rootId, compact, selected, expanded, dense],
  );
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const highlight = useMemo(() => ancestorIds(nodes, hovered || selected), [nodes, hovered, selected]);
  const target = layout.points.find((p) => p.node.id === selected);
  const fit = Math.min(1.12, size.width / layout.width, size.height / layout.height);
  const scale = zoom ?? Math.max(0.7, fit);
  const visible = useMemo(
    () => visibleTree(layout, { ...scroll, ...size, scale }, selected),
    [layout, scroll, size, scale, selected],
  );
  const scrollToNode = useCallback(
    (smooth = false) => {
      const el = viewport.current;
      if (!el || !target) return;
      const left = target.x * scale - el.clientWidth / 2;
      const top = target.y * scale - el.clientHeight / 2;
      const nearby = Math.abs(el.scrollLeft - left) < el.clientWidth && Math.abs(el.scrollTop - top) < el.clientHeight;
      el.scrollTo({ left, top, behavior: smooth && nearby && motionAllowed() ? 'smooth' : 'instant' });
    },
    [target, scale],
  );

  useLayoutEffect(() => {
    const el = viewport.current!;
    const resize = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    resize();
    return () => observer.disconnect();
  }, []);

  const previousSelection = useRef(selected);
  useEffect(() => {
    scrollToNode(previousSelection.current !== selected);
    previousSelection.current = selected;
  }, [selected, scrollToNode, size.width, size.height]);

  useLayoutEffect(() => {
    if (keyboardFocus.current) {
      viewport.current
        ?.querySelector<HTMLButtonElement>('.mt-node[aria-pressed="true"]')
        ?.focus({ preventScroll: true });
      keyboardFocus.current = false;
    }
  }, [selected]);

  const hasGroups = layout.points.some((p) => p.collapsed.length);
  const canFold = hasGroups || !compact || expanded.size > 0;
  const zoomBy = (factor: number) => setZoom(Math.min(2, Math.max(0.12, scale * factor)));

  return (
    <div className={`mt-drawing ${dense ? 'mt-dense' : ''}`}>
      <div className="mt-tools">
        <div className="mt-key" aria-label="分支图例">
          {(['initialize', 'weights', 'resume'] as const).map((mode) => (
            <span className={'mt-' + mode} key={mode}>
              <i />
              {MODE_LABELS[mode]}
            </span>
          ))}
          {nodes.some((n) => n.relation === 'promotion') && (
            <span className="mt-promotion">
              <i />
              命名模型
            </span>
          )}
        </div>
        <div className="mt-zoom">
          {canFold && (
            <Button
              type="text"
              size="small"
              onClick={() => {
                setExpanded(new Set());
                setCompact(!hasGroups);
              }}
            >
              {hasGroups ? '展开长链' : '折叠长链'}
            </Button>
          )}
          <Tooltip title="缩小">
            <Button type="text" aria-label="缩小" icon={<MinusOutlined />} onClick={() => zoomBy(1 / 1.2)} />
          </Tooltip>
          <button type="button" className="mt-percent" title="恢复原始大小" onClick={() => setZoom(1)}>
            {Math.round(scale * 100)}%
          </button>
          <Tooltip title="放大">
            <Button type="text" aria-label="放大" icon={<PlusOutlined />} onClick={() => zoomBy(1.2)} />
          </Tooltip>
          <Tooltip title="适应画布">
            <Button
              type="text"
              aria-label="适应画布"
              icon={<ExpandOutlined />}
              onClick={() => setZoom(Math.max(0.12, fit))}
            />
          </Tooltip>
          <Tooltip title="定位选中节点">
            <Button type="text" aria-label="定位选中节点" icon={<AimOutlined />} onClick={() => scrollToNode(true)} />
          </Tooltip>
        </div>
      </div>
      <div
        className="mt-viewport"
        ref={viewport}
        role="region"
        aria-label="横向模型分支图"
        onScroll={(e) => {
          if (layout.points.length > VIEWPORT_THRESHOLD) {
            setScroll({ left: e.currentTarget.scrollLeft, top: e.currentTarget.scrollTop });
          }
        }}
        onKeyDown={(e) => {
          if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
          const id = (e.target as HTMLElement).dataset.versionId;
          if (!id) return;
          const next = adjacentNode(layout, id, e.key);
          if (next && next !== selected) {
            e.preventDefault();
            setHovered('');
            keyboardFocus.current = true;
            onSelect(next);
          }
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || (e.target as Element).closest('button') || e.pointerType === 'touch') return;
          const el = e.currentTarget;
          el.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
        }}
        onPointerMove={(e) => {
          const start = drag.current;
          if (start) e.currentTarget.scrollTo(start.left + start.x - e.clientX, start.top + start.y - e.clientY);
        }}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
      >
        <div className="mt-center" style={{ width: layout.width * scale, height: layout.height * scale }}>
          <div
            className="mt-canvas"
            style={{ width: layout.width, height: layout.height, transform: `scale(${scale})` }}
          >
            <svg width={layout.width} height={layout.height} aria-hidden="true">
              {visible.edges.map((edge) => (
                <path
                  key={edge.to}
                  d={edge.path}
                  className={`mt-line mt-${tone(byId.get(edge.to)!)} ${highlight.has(edge.to) ? 'mt-on-path' : ''}`}
                  data-from={edge.from}
                  data-to={edge.to}
                  data-relation={edge.relation}
                />
              ))}
            </svg>
            {visible.points.map(({ node, collapsed, x, y }) => {
              const style = { left: x, top: y };
              if (collapsed.length) {
                const first = node.step;
                const last = byId.get(collapsed[collapsed.length - 1])?.step;
                return (
                  <button
                    key={node.id}
                    type="button"
                    className="mt-fold"
                    style={style}
                    onClick={() => {
                      setExpanded((old) => new Set([...old, ...collapsed]));
                      onSelect(node.id);
                    }}
                    aria-label={`展开第 ${first} 至 ${last} 步的 ${collapsed.length} 个检查点`}
                  >
                    <CompressOutlined /> {collapsed.length} 个
                    <span>
                      {first}–{last} 步
                    </span>
                  </button>
                );
              }
              const title = [node.name, `v${node.version}`, heading(node), nodeLabel(node), node.experiment_name]
                .filter(Boolean)
                .join(' · ');
              return (
                <button
                  key={node.id}
                  type="button"
                  style={style}
                  data-version-id={node.id}
                  tabIndex={node.id === selected ? 0 : -1}
                  aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Home End"
                  aria-label={title}
                  title={title}
                  aria-pressed={node.id === selected}
                  className={`mt-node mt-${tone(node)} mt-node-${node.format} ${highlight.has(node.id) ? 'mt-on-path' : ''}`}
                  onMouseEnter={() => setHovered(node.id)}
                  onMouseLeave={() => setHovered('')}
                  onClick={() => onSelect(node.id)}
                >
                  {heading(node) && <span className="mt-node-mode">{heading(node)}</span>}
                  <i className="mt-marker" />
                  <span className="mt-node-label">{nodeLabel(node)}</span>
                  {!dense && node.format === 'model' && node.relation !== 'root' && (
                    <span className="mt-node-time">{node.experiment_name || formatDateTime(node.created_at)}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
