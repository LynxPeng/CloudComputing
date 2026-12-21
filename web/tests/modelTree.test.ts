import { describe, expect, test } from 'vitest';
import {
  adjacentNode,
  ancestorIds,
  layoutTree,
  visibleTree,
  type ModelNode,
  type Relation,
} from '@/features/assets/model/modelTree';

function node(id: string, parent_id: string | null, relation: Relation = 'step'): ModelNode {
  return {
    id,
    asset_id: `asset-${id}`,
    version: 1,
    name: `model-${id}`,
    parent_id,
    relation,
    format: relation === 'finish' || relation === 'promotion' ? 'model' : 'checkpoint',
    start_mode: null,
    training_method: null,
    owner_id: null,
    experiment_id: null,
    experiment_name: null,
    source_run_id: null,
    source_attempt: null,
    source_status: null,
    step: null,
    repo_id: null,
    created_at: '2026-12-20T00:00:00Z',
  };
}

describe('modelTree', () => {
  test('a mid-run fork keeps the original attempt straight and each source on the left', () => {
    const nodes = [
      node('a', null, 'root'),
      node('b', 'a', 'initialize'),
      node('sft', 'b', 'weights'),
      node('tag', 'b', 'promotion'),
      node('resumed', 'b', 'resume'),
      node('c', 'b'),
      node('d', 'c', 'finish'),
      node('leaf', 'sft'),
      node('other', 'tag', 'weights'),
      node('nested', 'sft', 'weights'),
    ];
    const layout = layoutTree(nodes, 'a');
    const point = (id: string) => layout.points.find((p) => p.node.id === id)!;
    expect(layout.points).toHaveLength(nodes.length);
    expect(layout.edges).toHaveLength(nodes.length - 1);
    expect(point('b').y).toBe(point('c').y);
    expect(point('c').y).toBe(point('d').y);
    expect(point('sft').y).toBe(point('leaf').y);
    expect(point('resumed').y).toBeGreaterThan(point('nested').y);
    expect(point('tag').y).toBeGreaterThan(point('resumed').y);
    for (const item of layout.points) {
      if (item.node.parent_id) expect(point(item.node.parent_id).x).toBeLessThan(item.x);
      expect(item.x).toBeGreaterThan(0);
      expect(item.y).toBeGreaterThan(0);
      expect(item.x).toBeLessThan(layout.width);
      expect(item.y).toBeLessThan(layout.height);
      for (const other of layout.points) {
        if (item !== other) {
          expect(Math.abs(item.x - other.x) >= 100 || Math.abs(item.y - other.y) >= 85).toBe(true);
        }
      }
    }
    for (const edge of layout.edges) {
      expect(edge.path).not.toMatch(/NaN|undefined/);
      expect(point(edge.to).node.parent_id).toBe(edge.from);
      if (point(edge.to).y !== point(edge.from).y) {
        const bend = Number(edge.path.match(/Q(\d+),/)![1]);
        expect(bend - point(edge.from).x, 'vertical rail overlaps the parent caption').toBeGreaterThanOrEqual(56);
        expect(point(edge.to).x - bend, 'vertical rail overlaps the branch label').toBeGreaterThanOrEqual(56);
      }
    }
    expect([...ancestorIds(nodes, 'other')]).toEqual(['other', 'tag', 'b', 'a']);
    expect(adjacentNode(layout, 'c', 'ArrowLeft')).toBe('b');
    expect(adjacentNode(layout, 'b', 'ArrowRight')).toBe('c');
    expect(adjacentNode(layout, 'sft', 'ArrowUp')).toBe('c');
    expect(adjacentNode(layout, 'c', 'ArrowDown')).toBe('sft');
    expect(adjacentNode(layout, 'nested', 'Home')).toBe('a');
    expect(adjacentNode(layout, 'sft', 'End')).toBe('leaf');
  });

  test('compresses only uninterrupted step ranges and keeps explicit targets, tags and forks reachable', () => {
    const nodes = [node('root', null, 'root'), node('1', 'root', 'weights')];
    for (let i = 2; i <= 200; i++) nodes.push(node(String(i), String(i - 1)));
    nodes.push(node('fork', '40', 'resume'), node('chosen', '150', 'promotion'), node('model', '200', 'finish'));
    const compact = layoutTree(nodes, 'root', { selected: '87' });
    const visible = compact.points.filter((p) => !p.collapsed.length).map((p) => p.node.id);
    for (const id of ['root', '1', '40', '87', '150', '200', 'fork', 'chosen', 'model']) {
      expect(visible).toContain(id);
    }
    expect(compact.points.length).toBeLessThan(20);
    const group = compact.points.find((p) => p.collapsed.length)!;
    const opened = layoutTree(nodes, 'root', { selected: '87', expanded: new Set(group.collapsed) });
    const directlyVisible = opened.points.filter((p) => !p.collapsed.length).map((p) => p.node.id);
    expect(group.collapsed.every((id) => directlyVisible.includes(id))).toBe(true);
    expect(opened.points.some((p) => p.collapsed.length > 0)).toBe(true);
    const expanded = layoutTree(nodes, 'root', { compact: false });
    expect(expanded.points).toHaveLength(204);
    expect(expanded.edges).toHaveLength(203);
    expect(expanded.points.every((p) => !p.collapsed.length)).toBe(true);
    expect(new Set(compact.points.flatMap((p) => (p.collapsed.length ? p.collapsed : [p.node.id]))).size).toBe(204);
  });

  test('very long histories use iterative traversal and disconnected versions do not leak into the canvas', () => {
    const nodes = [node('0', null, 'root'), node('orphan', null, 'root')];
    for (let i = 1; i <= 20000; i++) nodes.push(node(String(i), String(i - 1)));
    const compact = layoutTree(nodes, '0');
    expect(compact.points.length).toBeLessThanOrEqual(5);
    expect(compact.points.some((p) => p.node.id === 'orphan')).toBe(false);
    expect(ancestorIds(nodes, '20000').size).toBe(20001);
  });

  test('expanded histories only mount nearby nodes, including the selected version and crossing edges', () => {
    const nodes = [node('root', null, 'root')];
    for (let i = 0; i < 2000; i++) nodes.push(node(String(i), 'root', 'weights'));
    const layout = layoutTree(nodes, 'root', { compact: false });
    const here = layout.points.find((p) => p.node.id === '700')!;
    const view = visibleTree(layout, { left: 0, top: here.y * 1.5, width: 900, height: 400, scale: 1.5 }, '1999');
    expect(view.points.length).toBeLessThan(15);
    expect(view.points.find((p) => p.node.id === '700')).toBeTruthy();
    expect(view.points.find((p) => p.node.id === '1999')).toBeTruthy();
    expect(view.points.find((p) => p.node.id === '0')).toBeUndefined();
    expect(view.edges.some((e) => e.to === '701')).toBe(true);
    expect(view.edges.some((e) => e.to === '1200')).toBe(true);
    expect(view.edges.some((e) => e.to === '100')).toBe(false);
    const chain = [node('root', null, 'root')];
    for (let i = 1; i < 10000; i++) chain.push(node(String(i), i === 1 ? 'root' : String(i - 1)));
    const expanded = layoutTree(chain, 'root', { compact: false });
    const end = visibleTree(expanded, { left: expanded.width - 900, top: 0, width: 900, height: 500, scale: 1 }, '9999');
    expect(end.points.length).toBeLessThan(20);
    expect(end.edges.length).toBeLessThan(20);
    expect(end.edges.some((e) => e.to === '9999')).toBe(true);
  });
});
