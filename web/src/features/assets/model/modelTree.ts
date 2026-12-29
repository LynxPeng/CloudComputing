import type { AssetVersion, JobState } from '@/shared/domain/types';

export type StartMode = 'initialize' | 'weights' | 'resume' | 'unknown';
export type Relation = StartMode | 'root' | 'step' | 'finish' | 'promotion';

export type ModelNode = Omit<AssetVersion, 'metadata' | 'format' | 'name'> & {
  name: string;
  format: 'model' | 'model_config' | 'checkpoint';
  parent_id: string | null;
  relation: Relation;
  start_mode: StartMode | null;
  training_method: 'full' | 'lora' | 'qlora' | null;
  owner_id: string | null;
  experiment_id: string | null;
  experiment_name: string | null;
  source_status: JobState | null;
  repo_id: string | null;
  example_id?: string | null;
};

export type ModelFamily = {
  root_id: string;
  name: string;
  version: number;
  architecture: string | null;
  parameters: number | null;
  latest_id: string;
  updated_at: string;
  node_count: number;
  checkpoint_count: number;
  branch_count: number;
  asset_names: string[];
};

export type ModelTreeData = { families: ModelFamily[]; root_id: string | null; nodes: ModelNode[] };

type Point = { x: number; y: number; node: ModelNode; collapsed: string[] };
type Edge = { from: string; to: string; path: string; relation: Relation; start: Point; end: Point };
type LayoutItem = { node: ModelNode; parent?: Point; index: number; siblings: number };

export function ancestorIds(nodes: ModelNode[], id: string) {
  const parents = new Map(nodes.map((node) => [node.id, node.parent_id]));
  const path = new Set<string>();
  let current: string | null | undefined = id;
  while (current && !path.has(current)) {
    path.add(current);
    current = parents.get(current);
  }
  return path;
}

function priority(node: ModelNode) {
  if (node.relation === 'step' || node.relation === 'finish') return 0;
  return node.relation === 'promotion' ? 2 : 1;
}

// Route longer vertical forks closer to the parent so they never cut a sibling's horizontal rail.
function route(parent: Point, child: Point, index: number, siblings: number) {
  const start = `M${parent.x},${parent.y}`;
  if (child.y === parent.y) return `${start} H${child.x}`;
  const corridor = child.x - parent.x - 116;
  const bend = Math.round(parent.x + 58 + (corridor * (siblings - index - 1)) / Math.max(1, siblings - 2));
  const r = 15;
  return `${start} H${bend - r} Q${bend},${parent.y} ${bend},${parent.y + r} V${child.y - r} Q${bend},${child.y} ${bend + r},${child.y} H${child.x}`;
}

export function layoutTree(
  nodes: ModelNode[],
  rootId: string,
  {
    compact = true,
    selected,
    expanded = new Set<string>(),
    dense = false,
  }: {
    compact?: boolean;
    dense?: boolean;
    selected?: string;
    expanded?: ReadonlySet<string>;
  } = {},
) {
  const children = new Map<string, ModelNode[]>();
  for (const node of nodes) {
    if (node.parent_id === null) continue;
    const group = children.get(node.parent_id) ?? [];
    group.push(node);
    children.set(node.parent_id, group);
  }
  for (const group of children.values()) group.sort((a, b) => priority(a) - priority(b));

  const points: Point[] = [];
  const edges: Edge[] = [];
  const root = nodes.find((item) => item.id === rootId);
  const pending: LayoutItem[] = root ? [{ node: root, index: 0, siblings: 1 }] : [];
  const seen = new Set<string>();
  let lane = 0;
  let width = 0;
  const rowHeight = dense ? 86 : 104;
  // Iterative depth-first traversal. The original run keeps its lane. Each further
  // child starts underneath the entire previous subtree, including nested forks.
  while (pending.length) {
    const { node, parent, index, siblings } = pending.pop()!;
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    let next = children.get(node.id) ?? [];
    const collapsed: string[] = [];
    if (compact && node.relation === 'step' && !expanded.has(node.id)) {
      let last = node;
      while (
        last.id !== selected &&
        !expanded.has(last.id) &&
        next.length === 1 &&
        next[0].relation === 'step' &&
        !seen.has(next[0].id)
      ) {
        collapsed.push(last.id);
        last = next[0];
        next = children.get(last.id) ?? [];
      }
      if (collapsed.length < 4) {
        collapsed.length = 0;
        next = children.get(node.id) ?? [];
      } else next = [last];
    }
    const gap = siblings === 1 ? 110 : 116 + Math.min(48, 12 * (siblings - 2));
    const point = { node, collapsed, x: parent ? parent.x + gap : 68, y: rowHeight / 2 + 4 + lane * rowHeight };
    points.push(point);
    width = Math.max(width, point.x + 68);
    if (parent) {
      edges.push({
        from: parent.node.id,
        to: node.id,
        path: route(parent, point, index, siblings),
        relation: node.relation,
        start: parent,
        end: point,
      });
    }
    if (!next.length) lane++;
    for (let i = next.length - 1; i >= 0; i--) {
      pending.push({ node: next[i], parent: point, index: i, siblings: next.length });
    }
  }
  return { points, edges, width, height: Math.max(1, lane) * rowHeight + 10, rowHeight };
}

type Layout = ReturnType<typeof layoutTree>;
type Viewport = { left: number; top: number; width: number; height: number; scale: number };
export const VIEWPORT_THRESHOLD = 160;

// Overscan one row and column. A vertical fork may cross the viewport while both ends are outside.
export function visibleTree(layout: Layout, viewport: Viewport, selected: string) {
  if (layout.points.length <= VIEWPORT_THRESHOLD) return layout;
  const { left, top, width, height, scale } = viewport;
  const x0 = left / scale - 140;
  const x1 = (left + width) / scale + 140;
  const y0 = top / scale - 110;
  const y1 = (top + height) / scale + 110;
  return {
    points: layout.points.filter((p) => p.node.id === selected || (p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1)),
    edges: layout.edges.filter((e) => e.start.x <= x1 && e.end.x >= x0 && e.start.y <= y1 && e.end.y >= y0),
  };
}

export function adjacentNode(layout: Layout, id: string, key: string): string | undefined {
  const current = layout.points.find((p) => p.node.id === id);
  if (!current) return;
  if (key === 'ArrowLeft') return current.node.parent_id ?? undefined;
  if (key === 'ArrowRight') return layout.edges.find((e) => e.from === id)?.to;
  if (key === 'Home') return layout.points[0].node.id;
  if (key === 'End') return layout.points.filter((p) => p.y === current.y).at(-1)?.node.id;
  if (key !== 'ArrowUp' && key !== 'ArrowDown') return;
  const y = current.y + (key === 'ArrowUp' ? -1 : 1) * layout.rowHeight;
  let nearest: Point | undefined;
  for (const p of layout.points) {
    if (p.y === y && (!nearest || Math.abs(p.x - current.x) < Math.abs(nearest.x - current.x))) nearest = p;
  }
  return nearest?.node.id;
}
