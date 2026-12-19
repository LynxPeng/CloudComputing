import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutTree, ancestorIds, visibleTree, adjacentNode } from '../src/modelTree.ts';

function node(id, parent_id, relation = 'step') {
  return {
    id,
    parent_id,
    relation,
    format: relation === 'finish' || relation === 'promotion' ? 'model' : 'checkpoint',
  };
}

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
  const point = (id) => layout.points.find((p) => p.node.id === id);
  assert.equal(layout.points.length, nodes.length);
  assert.equal(layout.edges.length, nodes.length - 1);
  assert.equal(point('b').y, point('c').y);
  assert.equal(point('c').y, point('d').y);
  assert.equal(point('sft').y, point('leaf').y);
  assert.ok(point('resumed').y > point('nested').y);
  assert.ok(point('tag').y > point('resumed').y);
  for (const item of layout.points) {
    if (item.node.parent_id) assert.ok(point(item.node.parent_id).x < item.x);
    assert.ok(item.x > 0 && item.y > 0 && item.x < layout.width && item.y < layout.height);
    for (const other of layout.points) {
      if (item !== other) assert.ok(Math.abs(item.x - other.x) >= 100 || Math.abs(item.y - other.y) >= 85);
    }
  }
  for (const edge of layout.edges) {
    assert.doesNotMatch(edge.path, /NaN|undefined/);
    assert.equal(point(edge.to).node.parent_id, edge.from);
    if (point(edge.to).y !== point(edge.from).y) {
      const bend = Number(edge.path.match(/Q(\d+),/)[1]);
      assert.ok(bend - point(edge.from).x >= 56, 'vertical rail overlaps the parent caption');
      assert.ok(point(edge.to).x - bend >= 56, 'vertical rail overlaps the branch label');
    }
  }
  assert.deepEqual([...ancestorIds(nodes, 'other')], ['other', 'tag', 'b', 'a']);
  assert.equal(adjacentNode(layout, 'c', 'ArrowLeft'), 'b');
  assert.equal(adjacentNode(layout, 'b', 'ArrowRight'), 'c');
  assert.equal(adjacentNode(layout, 'sft', 'ArrowUp'), 'c');
  assert.equal(adjacentNode(layout, 'c', 'ArrowDown'), 'sft');
  assert.equal(adjacentNode(layout, 'nested', 'Home'), 'a');
  assert.equal(adjacentNode(layout, 'sft', 'End'), 'leaf');
});

test('compresses only uninterrupted step ranges and keeps explicit targets, tags and forks reachable', () => {
  const nodes = [node('root', null, 'root'), node('1', 'root', 'weights')];
  for (let i = 2; i <= 200; i++) nodes.push(node(String(i), String(i - 1)));
  nodes.push(node('fork', '40', 'resume'), node('chosen', '150', 'promotion'), node('model', '200', 'finish'));
  const compact = layoutTree(nodes, 'root', { selected: '87' });
  const visible = compact.points.filter((p) => !p.collapsed.length).map((p) => p.node.id);
  for (const id of ['root', '1', '40', '87', '150', '200', 'fork', 'chosen', 'model']) assert.ok(visible.includes(id));
  assert.ok(compact.points.length < 20);
  const group = compact.points.find((p) => p.collapsed.length);
  const opened = layoutTree(nodes, 'root', { selected: '87', expanded: new Set(group.collapsed) });
  const directlyVisible = opened.points.filter((p) => !p.collapsed.length).map((p) => p.node.id);
  assert.ok(group.collapsed.every((id) => directlyVisible.includes(id)));
  assert.ok(opened.points.some((p) => p.collapsed.length));
  const expanded = layoutTree(nodes, 'root', { compact: false });
  assert.equal(expanded.points.length, 204);
  assert.equal(expanded.edges.length, 203);
  assert.equal(
    expanded.points.every((p) => !p.collapsed.length),
    true,
  );
  assert.equal(new Set(compact.points.flatMap((p) => (p.collapsed.length ? p.collapsed : [p.node.id]))).size, 204);
});

test('very long histories use iterative traversal and disconnected versions do not leak into the canvas', () => {
  const nodes = [node('0', null, 'root'), node('orphan', null, 'root')];
  for (let i = 1; i <= 20000; i++) nodes.push(node(String(i), String(i - 1)));
  const compact = layoutTree(nodes, '0');
  assert.ok(compact.points.length <= 5);
  assert.equal(
    compact.points.some((p) => p.node.id === 'orphan'),
    false,
  );
  assert.equal(ancestorIds(nodes, '20000').size, 20001);
});

test('expanded histories only mount nearby nodes, including the selected version and crossing edges', () => {
  const nodes = [node('root', null, 'root')];
  for (let i = 0; i < 2000; i++) nodes.push(node(String(i), 'root', 'weights'));
  const layout = layoutTree(nodes, 'root', { compact: false });
  const here = layout.points.find((p) => p.node.id === '700');
  const view = visibleTree(layout, { left: 0, top: here.y * 1.5, width: 900, height: 400, scale: 1.5 }, '1999');
  assert.ok(view.points.length < 15);
  assert.ok(view.points.find((p) => p.node.id === '700'));
  assert.ok(view.points.find((p) => p.node.id === '1999'));
  assert.ok(!view.points.find((p) => p.node.id === '0'));
  assert.ok(view.edges.some((e) => e.to === '701'));
  assert.ok(view.edges.some((e) => e.to === '1200'));
  assert.ok(!view.edges.some((e) => e.to === '100'));
  const chain = [node('root', null, 'root')];
  for (let i = 1; i < 10000; i++) chain.push(node(String(i), i === 1 ? 'root' : String(i - 1)));
  const expanded = layoutTree(chain, 'root', { compact: false });
  const end = visibleTree(expanded, { left: expanded.width - 900, top: 0, width: 900, height: 500, scale: 1 }, '9999');
  assert.ok(end.points.length < 20 && end.edges.length < 20);
  assert.ok(end.edges.some((e) => e.to === '9999'));
});
