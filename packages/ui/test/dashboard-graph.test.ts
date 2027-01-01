import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LinkLetter, LinkNode, LinksReply, LinkStart } from '@polyforge/contract';
import { layoutGraph, litIds, MAIN_LETTERS, MAIN_STARTS, MANY_LINES, MAX_COLUMN_NODES } from '../src/workitem/dashboard/graph/layout.ts';
import type { LayoutEdge, LayoutNode } from '../src/workitem/dashboard/graph/types.ts';
import type * as GraphModule from '../src/workitem/dashboard/graph/Graph.tsx';

type Point = { x: number; y: number };

function samplePath(d: string, steps = 32): Point[] {
  const tokens = d.match(/[MCL]|-?\d+(?:\.\d+)?/g) ?? [];
  const points: Point[] = [];
  let i = 0;
  let cx = 0;
  let cy = 0;
  while (i < tokens.length) {
    const cmd = tokens[i++]!;
    if (cmd === 'M') {
      cx = Number(tokens[i++]);
      cy = Number(tokens[i++]);
    } else if (cmd === 'L') {
      const nx = Number(tokens[i++]);
      const ny = Number(tokens[i++]);
      for (let s = 1; s < steps; s++) {
        const t = s / steps;
        points.push({ x: cx + (nx - cx) * t, y: cy + (ny - cy) * t });
      }
      cx = nx;
      cy = ny;
    } else if (cmd === 'C') {
      const x1 = Number(tokens[i++]);
      const y1 = Number(tokens[i++]);
      const x2 = Number(tokens[i++]);
      const y2 = Number(tokens[i++]);
      const nx = Number(tokens[i++]);
      const ny = Number(tokens[i++]);
      for (let s = 1; s < steps; s++) {
        const t = s / steps;
        const u = 1 - t;
        const x = u * u * u * cx + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * nx;
        const y = u * u * u * cy + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * ny;
        points.push({ x, y });
      }
      cx = nx;
      cy = ny;
    }
  }
  return points;
}

function assertNoNodeOverlap(nodes: LayoutNode[]) {
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i]!;
      const b = nodes[j]!;
      const separated = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
      assert.equal(separated, true, `nodes ${a.id} and ${b.id} overlap`);
    }
  }
}

function assertEdgesClearNodes(nodes: LayoutNode[], edges: LayoutEdge[]) {
  for (const edge of edges) {
    const pts = samplePath(edge.path);
    assert.ok(pts.length > 0, `edge ${edge.id} has empty path`);
    for (const pt of pts) {
      for (const node of nodes) {
        const inside = pt.x > node.x + 0.5 && pt.x < node.x + node.w - 0.5
          && pt.y > node.y + 0.5 && pt.y < node.y + node.h - 0.5;
        assert.equal(inside, false, `edge ${edge.id} crosses node ${node.id} at (${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})`);
      }
    }
  }
}

function makeMediumData(): LinksReply {
  const nodes: LinkNode[] = [
    { id: 'p:alice', kind: 'person', name: '林晨' },
    { id: 'p:bob', kind: 'person', name: '周航' },
    { id: 't:daily', kind: 'timer', name: '每日巡检' },
    { id: 's:order', kind: 'session', name: '订单重构主会话', harness: 'claude' },
    { id: 's:shop', kind: 'session', name: '商城前端改版', harness: 'codex' },
    { id: 's:ops', kind: 'session', name: '发布值守会话', harness: 'pi' },
    { id: 's:pay', kind: 'session', name: '支付对账排查', harness: 'antigravity' },
    { id: 'a:code', kind: 'agent', name: '写代码', harness: 'codex' },
    { id: 'a:review', kind: 'agent', name: '代码审查', harness: 'claude' },
    { id: 'a:plan', kind: 'agent', name: '审方案', harness: 'antigravity' },
    { id: 'a:duty', kind: 'agent', name: '线上值守', harness: 'pi' },
    { id: 'a:look', kind: 'agent', name: '页面验收', harness: 'claude' },
  ];
  const starts: LinkStart[] = [];
  const addStarts = (from: string, to: string, count: number, live?: true) => {
    for (let i = 0; i < count; i++) {
      starts.push({ from, to, session: `${from}-${to}-${i}`, at: 1_700_000_000_000 + i * 1000, live: i === 0 ? live : undefined });
    }
  };
  addStarts('p:alice', 's:order', 5);
  addStarts('p:alice', 's:shop', 3);
  addStarts('p:bob', 's:ops', 4);
  addStarts('p:bob', 's:pay', 2);
  addStarts('s:order', 'a:code', 8, true);
  addStarts('s:order', 'a:review', 6);
  addStarts('s:order', 'a:plan', 2);
  addStarts('s:shop', 'a:code', 4);
  addStarts('s:shop', 'a:look', 5, true);
  addStarts('s:ops', 'a:duty', 4);
  addStarts('s:pay', 'a:review', 3);
  addStarts('t:daily', 'a:duty', 6);
  addStarts('p:alice', 'a:plan', 2);
  const letters: LinkLetter[] = [
    { from: 's:order', to: 's:shop', at: 1_700_000_100_000, session: 's:order' },
    { from: 's:shop', to: 's:order', at: 1_700_000_101_000, session: 's:shop' },
    { from: 's:ops', to: 's:pay', at: 1_700_000_102_000, session: 's:ops' },
    { from: 'a:code', to: 'a:review', at: 1_700_000_103_000, session: 'a:code' },
    { from: 'a:review', to: 'a:code', at: 1_700_000_104_000, session: 'a:review' },
    { from: 'a:code', to: 'a:review', at: 1_700_000_105_000, session: 'a:code' },
    { from: 'p:alice', to: 'p:bob', at: 1_700_000_106_000, session: 's:order' },
  ];
  return { nodes, starts, letters };
}

function makeDenseData(): LinksReply {
  const nodes: LinkNode[] = [];
  const starts: LinkStart[] = [];
  const letters: LinkLetter[] = [];
  for (let i = 0; i < 4; i++) nodes.push({ id: `p:${i}`, kind: 'person', name: `成员${i + 1}` });
  for (let i = 0; i < 10; i++) nodes.push({ id: `s:${i}`, kind: 'session', name: `主会话${i + 1}` });
  for (let i = 0; i < 8; i++) nodes.push({ id: `a:${i}`, kind: 'agent', name: `智能体${i + 1}` });

  let seq = 0;
  const pushStart = (from: string, to: string, count: number, live?: true) => {
    for (let k = 0; k < count; k++) {
      starts.push({ from, to, session: `run-${seq++}`, at: 1_700_000_000_000 + seq * 1000, live: k === 0 ? live : undefined });
    }
  };
  let startPairs = 0;
  for (let s = 0; s < 10 && startPairs < 40; s++) {
    for (let a = 0; a < 4 && startPairs < 40; a++) {
      const target = (s + a) % 8;
      const weight = 42 - startPairs;
      const isTailLive = startPairs === 38 || startPairs === 39;
      pushStart(`s:${s}`, `a:${target}`, isTailLive ? 1 : weight, isTailLive ? true : undefined);
      startPairs++;
    }
  }
  let letterPairs = 0;
  for (let i = 0; i < 10 && letterPairs < 20; i++) {
    for (let j = i + 1; j < 10 && letterPairs < 20; j++) {
      const weight = 22 - letterPairs;
      for (let k = 0; k < weight; k++) {
        letters.push({ from: `s:${i}`, to: `s:${j}`, at: 1_700_001_000_000 + (seq++) * 1000, session: `s:${i}` });
      }
      letterPairs++;
    }
  }
  return { nodes, starts, letters };
}

test('layout produces identical coordinates on repeated runs and shuffled inputs', () => {
  const data = makeMediumData();
  const first = layoutGraph(data, { width: 760 });
  const second = layoutGraph(data, { width: 760 });
  assert.deepEqual(first, second);

  const shuffled: LinksReply = {
    nodes: [...data.nodes].reverse(),
    starts: [...data.starts].reverse(),
    letters: [...data.letters].reverse(),
  };
  const third = layoutGraph(shuffled, { width: 760 });
  assert.deepEqual(
    first.nodes.map(n => [n.id, n.x, n.y, n.w, n.h]),
    third.nodes.map(n => [n.id, n.x, n.y, n.w, n.h]),
  );
  assert.deepEqual(
    first.edges.map(e => [e.id, e.path, e.thick, e.faint]),
    third.edges.map(e => [e.id, e.path, e.thick, e.faint]),
  );
});

test('places people in column 0, sessions and timers in column 1, agents in column 2', () => {
  const layout = layoutGraph(makeMediumData(), { width: 760 });
  const byId = new Map(layout.nodes.map(n => [n.id, n]));
  assert.equal(byId.get('p:alice')?.column, 0);
  assert.equal(byId.get('t:daily')?.column, 1);
  assert.equal(byId.get('s:order')?.column, 1);
  assert.equal(byId.get('a:code')?.column, 2);
  assert.ok(byId.get('p:alice')!.x < byId.get('s:order')!.x);
  assert.ok(byId.get('s:order')!.x < byId.get('a:code')!.x);
});

test('two-pass barycenter ordering untangles crossed edges', () => {
  const data: LinksReply = {
    nodes: [
      { id: 's:top', kind: 'session', name: '会话上' },
      { id: 's:bot', kind: 'session', name: '会话下' },
      { id: 'a:first', kind: 'agent', name: '智能体甲' },
      { id: 'a:second', kind: 'agent', name: '智能体乙' },
    ],
    starts: [
      { from: 's:top', to: 'a:second', session: 'r1', at: 1 },
      { from: 's:top', to: 'a:second', session: 'r2', at: 2 },
      { from: 's:top', to: 'a:second', session: 'r3', at: 3 },
      { from: 's:bot', to: 'a:first', session: 'r4', at: 4 },
      { from: 's:bot', to: 'a:first', session: 'r5', at: 5 },
    ],
    letters: [],
  };
  const layout = layoutGraph(data, { width: 640 });
  const byId = new Map(layout.nodes.map(n => [n.id, n]));
  assert.ok(byId.get('s:top')!.y < byId.get('s:bot')!.y);
  assert.ok(byId.get('a:second')!.y < byId.get('a:first')!.y);
});

test('prunes 60 edges to the top 14 starts, top 6 letters, plus live edges until showAll is enabled', () => {
  assert.equal(MANY_LINES, 24);
  assert.equal(MAIN_STARTS, 14);
  assert.equal(MAIN_LETTERS, 6);

  const dense = makeDenseData();
  const pruned = layoutGraph(dense, { width: 820 });
  assert.equal(pruned.edges.length, 60);

  const fullStarts = pruned.edges.filter(e => e.kind === 'start' && !e.faint);
  const fullLetters = pruned.edges.filter(e => e.kind === 'letter' && !e.faint);
  const faintEdges = pruned.edges.filter(e => e.faint);
  const liveEdges = pruned.edges.filter(e => e.live > 0);
  assert.equal(liveEdges.length, 2);
  assert.equal(fullStarts.length, 16);
  assert.equal(fullLetters.length, 6);
  assert.equal(faintEdges.length, 38);

  const allShown = layoutGraph(dense, { width: 820, showAll: true });
  assert.equal(allShown.edges.filter(e => e.faint).length, 0);
  assert.equal(allShown.edges.filter(e => !e.faint).length, 60);
});

test('merges nodes beyond 14 per column into a single grouped node', () => {
  assert.equal(MAX_COLUMN_NODES, 14);
  const nodes: LinkNode[] = [{ id: 's:hub', kind: 'session', name: '主控会话' }];
  const starts: LinkStart[] = [];
  for (let i = 0; i < 18; i++) {
    nodes.push({ id: `a:${i}`, kind: 'agent', name: `智能体${i + 1}` });
    const count = 20 - i;
    for (let k = 0; k < count; k++) {
      starts.push({ from: 's:hub', to: `a:${i}`, session: `r-${i}-${k}`, at: i * 100 + k });
    }
  }
  const layout = layoutGraph({ nodes, starts, letters: [] }, { width: 700 });
  const agentNodes = layout.nodes.filter(n => n.column === 2);
  assert.equal(agentNodes.length, 14);
  const other = agentNodes.find(n => n.grouped && n.grouped > 0);
  assert.ok(other);
  assert.equal(other.name, '另外 5 个');
  assert.equal(other.grouped, 5);
});

test('drops self-loops created when two merged nodes communicate with each other', () => {
  const nodes: LinkNode[] = [{ id: 'a:target', kind: 'agent', name: '写代码' }];
  const starts: LinkStart[] = [];
  for (let i = 0; i < 16; i++) {
    nodes.push({ id: `s:${i}`, kind: 'session', name: `主会话${i + 1}` });
    const count = 20 - i;
    for (let k = 0; k < count; k++) {
      starts.push({ from: `s:${i}`, to: 'a:target', session: `r-${i}-${k}`, at: i * 100 + k });
    }
  }
  starts.push({ from: 's:14', to: 's:15', session: 'r-self-start', at: 9999 });
  const letters: LinkLetter[] = [
    { from: 's:14', to: 's:15', at: 10_000, session: 's:14' },
    { from: 's:0', to: 's:15', at: 10_001, session: 's:0' },
  ];
  const layout = layoutGraph({ nodes, starts, letters }, { width: 700 });
  assert.equal(layout.edges.some(edge => edge.from === edge.to), false);
  assert.ok(layout.edges.some(edge => edge.kind === 'letter' && edge.from === '__other__:1' && edge.to === 's:0'));
});

test('nodes never overlap and edges never cross node boxes across desktop, dense, and narrow layouts', () => {
  const mediumDesktop = layoutGraph(makeMediumData(), { width: 780 });
  assertNoNodeOverlap(mediumDesktop.nodes);
  assertEdgesClearNodes(mediumDesktop.nodes, mediumDesktop.edges);

  const mediumPhone = layoutGraph(makeMediumData(), { width: 360 });
  assertNoNodeOverlap(mediumPhone.nodes);
  assertEdgesClearNodes(mediumPhone.nodes, mediumPhone.edges);
  const alicePhone = mediumPhone.nodes.find(n => n.id === 'p:alice')!;
  const timerPhone = mediumPhone.nodes.find(n => n.id === 't:daily')!;
  const sessionPhone = mediumPhone.nodes.find(n => n.id === 's:order')!;
  assert.equal(alicePhone.w, 34);
  assert.equal(timerPhone.x, sessionPhone.x);
  assert.equal(timerPhone.w, sessionPhone.w);
  assert.equal(timerPhone.label, '每日巡检');

  const threeCharPhone = layoutGraph({
    nodes: [
      { id: 'p:three', kind: 'person', name: '陈思远' },
      { id: 's:one', kind: 'session', name: '主会话' },
      { id: 'a:one', kind: 'agent', name: '写代码' },
    ],
    starts: [
      { from: 'p:three', to: 's:one', session: 'r1', at: 1 },
      { from: 's:one', to: 'a:one', session: 'r2', at: 2 },
    ],
    letters: [],
  }, { width: 360 });
  assert.equal(threeCharPhone.nodes.find(n => n.id === 'p:three')?.label, '陈思远');

  const normalScale = layoutGraph(makeMediumData(), { width: 780, scale: 1 });
  const largeScale = layoutGraph(makeMediumData(), { width: 780, scale: 1.5 });
  assert.ok(largeScale.nodes.find(n => n.id === 's:shop')!.label.length < normalScale.nodes.find(n => n.id === 's:shop')!.label.length);

  const dense = layoutGraph(makeDenseData(), { width: 820, showAll: true });
  assertNoNodeOverlap(dense.nodes);
  assertEdgesClearNodes(dense.nodes, dense.edges);
});

test('staggers outgoing ports in vertical target order and caps line thickness', () => {
  const nodes: LinkNode[] = [
    { id: 's:one', kind: 'session', name: '主会话' },
    { id: 'a:1', kind: 'agent', name: '智能体1' },
    { id: 'a:2', kind: 'agent', name: '智能体2' },
    { id: 'a:3', kind: 'agent', name: '智能体3' },
  ];
  const starts: LinkStart[] = [];
  const push = (to: string, n: number) => {
    for (let i = 0; i < n; i++) starts.push({ from: 's:one', to, session: `${to}-${i}`, at: i });
  };
  push('a:1', 100);
  push('a:2', 10);
  push('a:3', 1);

  const layout = layoutGraph({ nodes, starts, letters: [] }, { width: 640 });
  const nodeById = new Map(layout.nodes.map(n => [n.id, n]));
  const orderedEdges = layout.edges
    .filter(e => e.from === 's:one')
    .sort((a, b) => nodeById.get(a.to)!.y - nodeById.get(b.to)!.y);

  assert.equal(orderedEdges.length, 3);
  const portYs = orderedEdges.map(e => Number(e.path.match(/^M-?\d+(?:\.\d+)? (-?\d+(?:\.\d+)?)/)?.[1]));
  assert.ok(portYs[0]! < portYs[1]! && portYs[1]! < portYs[2]!);
  for (const edge of orderedEdges) {
    assert.ok(edge.thick >= 1.5 && edge.thick <= 12);
  }
});

test('litIds highlights a picked node, its connected edges, and person-owned downstream edges', () => {
  const layout = layoutGraph(makeMediumData(), { width: 780 });
  assert.equal(litIds(layout, null), null);

  const forAgent = litIds(layout, 'a:look')!;
  assert.ok(forAgent.has('a:look'));
  assert.ok(forAgent.has('s:shop'));
  assert.ok(forAgent.has('start|s:shop|a:look'));
  assert.equal(forAgent.has('s:ops'), false);

  const forPerson = litIds(layout, 'p:alice')!;
  assert.ok(forPerson.has('p:alice'));
  assert.ok(forPerson.has('s:order'));
  assert.ok(forPerson.has('start|s:order|a:code'));
  assert.ok(forPerson.has('a:code'));
  assert.equal(forPerson.has('s:ops'), false);

  const forEdge = litIds(layout, 'letter|a:code|a:review')!;
  assert.ok(forEdge.has('letter|a:code|a:review'));
  assert.ok(forEdge.has('a:code'));
  assert.ok(forEdge.has('a:review'));
  assert.equal(forEdge.has('s:order'), false);
});

test('RelationGraph renders SVG marks, show-all button, and screen-reader table', () => {
  const bundled = buildSync({
    entryPoints: [new URL('../src/workitem/dashboard/graph/Graph.tsx', import.meta.url).pathname],
    bundle: true,
    jsx: 'automatic',
    external: ['react'],
    format: 'cjs',
    write: false,
    loader: { '.css': 'empty' },
  }).outputFiles[0]!.text;
  const mod = { exports: {} };
  new Function('module', 'require', bundled)(mod, createRequire(import.meta.url));
  const { RelationGraph, RelationTable } = mod.exports as typeof GraphModule;

  const denseHtml = renderToStaticMarkup(createElement(RelationGraph, { data: makeDenseData(), width: 820 }));
  assert.match(denseHtml, /<svg[^>]*class="graph-plot"/);
  assert.match(denseHtml, /graph-edge-faint/);
  assert.match(denseHtml, /看全部 60 条线/);
  assert.match(denseHtml, /class="graph-sr"[^>]*>.*<table/);
  assert.match(denseHtml, /<animateMotion/);

  const tableHtml = renderToStaticMarkup(createElement(RelationTable, { layout: layoutGraph(makeMediumData(), { width: 780 }) }));
  assert.match(tableHtml, /class="dash-twin"/);
  assert.match(tableHtml, /订单重构主会话/);
  assert.match(tableHtml, /写代码/);
  assert.match(tableHtml, /派活/);
  assert.match(tableHtml, /写信/);
  assert.match(tableHtml, /正在跑/);
  assert.doesNotMatch(tableHtml, /<th scope="row">林晨<\/th><td>订单重构主会话<\/td>/);
  assert.match(tableHtml, /<th scope="row">林晨<\/th><td>审方案<\/td>/);
  assert.equal((tableHtml.match(/<tr>/g) ?? []).length, 1 + 13);

  const noLiveHtml = renderToStaticMarkup(createElement(RelationTable, {
    layout: layoutGraph(makeMediumData(), { width: 780 }),
    hideLive: true,
  }));
  assert.doesNotMatch(noLiveHtml, /正在跑/);

  const unrecordedHtml = renderToStaticMarkup(createElement(RelationGraph, {
    data: {
      nodes: [
        { id: 'p:me', kind: 'person', name: '你' },
        { id: 'p:yuan', kind: 'person', name: '阿远' },
      ],
      starts: [],
      letters: [{ from: 'p:me', to: 'p:yuan', at: 1, session: '' }],
    },
    width: 640,
    unrecorded: new Set(['p:yuan']),
  }));
  assert.doesNotMatch(unrecordedHtml, /aria-label="阿远，0 次"/);
  assert.match(unrecordedHtml, /aria-label="阿远"/);
  assert.equal((unrecordedHtml.match(/>0 次</g) ?? []).length, 1);
});

test('thickness is computed separately for person-to-session and dispatch-to-agent layers', () => {
  const baseNodes: LinkNode[] = [
    { id: 's:1', kind: 'session', name: '会话一' },
    { id: 's:2', kind: 'session', name: '会话二' },
    { id: 'a:1', kind: 'agent', name: '智能体一' },
    { id: 'a:2', kind: 'agent', name: '智能体二' },
  ];
  const baseStarts: LinkStart[] = [
    ...Array.from({ length: 10 }, (_, i) => ({ from: 's:1', to: 'a:1', session: `a-${i}`, at: i })),
    ...Array.from({ length: 2 }, (_, i) => ({ from: 's:1', to: 'a:2', session: `b-${i}`, at: i })),
    ...Array.from({ length: 10 }, (_, i) => ({ from: 's:2', to: 'a:1', session: `c-${i}`, at: i })),
  ];
  const withoutPerson = layoutGraph({ nodes: baseNodes, starts: baseStarts, letters: [] }, { width: 760 });
  const withPerson = layoutGraph({
    nodes: [{ id: 'p:me', kind: 'person', name: '你' }, ...baseNodes],
    starts: [
      ...baseStarts,
      ...Array.from({ length: 100 }, (_, i) => ({ from: 'p:me', to: 's:1', session: `p1-${i}`, at: i })),
      ...Array.from({ length: 100 }, (_, i) => ({ from: 'p:me', to: 's:2', session: `p2-${i}`, at: i })),
    ],
    letters: [],
  }, { width: 760 });

  const thickOf = (layout: ReturnType<typeof layoutGraph>, id: string) => layout.edges.find(e => e.id === id)!.thick;
  assert.equal(thickOf(withPerson, 'start|s:1|a:1'), thickOf(withoutPerson, 'start|s:1|a:1'));
  assert.equal(thickOf(withPerson, 'start|s:1|a:2'), thickOf(withoutPerson, 'start|s:1|a:2'));
  assert.ok(thickOf(withPerson, 'start|s:1|a:1') > thickOf(withPerson, 'start|s:1|a:2'));
});

test('pruning threshold and top-14 starts exclude person-to-session edges', () => {
  const nodes: LinkNode[] = [{ id: 'p:me', kind: 'person', name: '你' }];
  const starts: LinkStart[] = [];
  for (let i = 0; i < 10; i++) nodes.push({ id: `s:${i}`, kind: 'session', name: `会话${i}` });
  for (let i = 0; i < 5; i++) nodes.push({ id: `a:${i}`, kind: 'agent', name: `智能体${i}` });

  for (let i = 0; i < 10; i++) {
    for (let k = 0; k < 50; k++) starts.push({ from: 'p:me', to: `s:${i}`, session: `ps-${i}-${k}`, at: k });
  }
  for (let i = 0; i < 20; i++) {
    starts.push({ from: `s:${Math.floor(i / 5)}`, to: `a:${i % 5}`, session: `sa-${i}`, at: i });
  }
  const under = layoutGraph({ nodes, starts, letters: [] }, { width: 820 });
  assert.equal(under.edges.length, 30);
  assert.equal(under.edges.filter(e => e.faint).length, 0);

  for (let i = 20; i < 25; i++) {
    starts.push({ from: `s:${Math.floor(i / 5)}`, to: `a:${i % 5}`, session: `sa-${i}`, at: i });
  }
  const over = layoutGraph({ nodes, starts, letters: [] }, { width: 820 });
  const psEdges = over.edges.filter(e => e.from === 'p:me');
  const saEdges = over.edges.filter(e => e.from !== 'p:me');
  assert.equal(psEdges.every(e => !e.faint), true);
  assert.equal(saEdges.filter(e => !e.faint).length, MAIN_STARTS);
  assert.equal(saEdges.filter(e => e.faint).length, saEdges.length - MAIN_STARTS);
});

test('direct person-to-agent skip edges route above column 1 rather than looping under the bottom', () => {
  const nodes: LinkNode[] = [
    { id: 'p:me', kind: 'person', name: '你' },
    { id: 's:1', kind: 'session', name: '主会话一' },
    { id: 's:2', kind: 'session', name: '主会话二' },
    { id: 's:3', kind: 'session', name: '主会话三' },
    { id: 'a:1', kind: 'agent', name: '智能体一' },
    { id: 'a:2', kind: 'agent', name: '智能体二' },
    { id: 'a:3', kind: 'agent', name: '智能体三' },
    { id: 'a:4', kind: 'agent', name: '智能体四' },
    { id: 'a:dig', kind: 'agent', name: '排查问题' },
  ];
  const starts: LinkStart[] = [
    { from: 'p:me', to: 's:1', session: 'p1', at: 1 },
    { from: 'p:me', to: 's:2', session: 'p2', at: 2 },
    { from: 'p:me', to: 's:3', session: 'p3', at: 3 },
    { from: 's:1', to: 'a:1', session: 'r1', at: 1 },
    { from: 's:1', to: 'a:2', session: 'r2', at: 2 },
    { from: 's:2', to: 'a:3', session: 'r3', at: 3 },
    { from: 's:3', to: 'a:4', session: 'r4', at: 4 },
    { from: 'p:me', to: 'a:dig', session: 'r5', at: 5 },
  ];
  const layout = layoutGraph({ nodes, starts, letters: [] }, { width: 760 });
  assertNoNodeOverlap(layout.nodes);
  assertEdgesClearNodes(layout.nodes, layout.edges);

  const col1Top = Math.min(...layout.nodes.filter(n => n.column === 1).map(n => n.y));
  const col1Bottom = Math.max(...layout.nodes.filter(n => n.column === 1).map(n => n.y + n.h));
  const direct = layout.edges.find(e => e.id === 'start|p:me|a:dig')!;
  const pts = samplePath(direct.path);
  const minY = Math.min(...pts.map(p => p.y));
  const maxY = Math.max(...pts.map(p => p.y));
  const digNode = layout.nodes.find(n => n.id === 'a:dig')!;
  assert.ok(minY < col1Top, `expected skip edge to pass above col 1 (${col1Top}), got minY=${minY}`);
  assert.ok(maxY <= Math.max(col1Bottom, digNode.y + digNode.h), `expected skip edge not to dip below graph, got maxY=${maxY}`);
});

test('layoutGraph aggregates weighted starts and letters without expanding counts', () => {
  const layout = layoutGraph({
    nodes: [
      { id: 's:1', kind: 'session', name: '商城改版' },
      { id: 'a:1', kind: 'agent', name: '写代码' },
      { id: 'p:1', kind: 'person', name: '你' },
      { id: 'p:2', kind: 'person', name: '林川' },
    ],
    starts: [{ from: 's:1', to: 'a:1', session: '', at: 100, count: 5 }],
    letters: [{ from: 'p:1', to: 'p:2', session: '', at: 200, count: 3 }],
  }, { width: 700 });
  const startEdge = layout.edges.find(e => e.id === 'start|s:1|a:1')!;
  const letterEdge = layout.edges.find(e => e.id === 'letter|p:1|p:2')!;
  assert.equal(startEdge.count, 5);
  assert.equal(startEdge.starts.length, 1);
  assert.equal(letterEdge.count, 3);
  assert.equal(letterEdge.letters.length, 1);
});

test('event link nodes lay out in column 1 with soft pill height like timers', () => {
  const layout = layoutGraph({
    nodes: [
      { id: 'e:l-pr', kind: 'event', name: '事件' },
      { id: 'a:review', kind: 'agent', name: '代审' },
    ],
    starts: [{ from: 'e:l-pr', to: 'a:review', session: 's-1', at: 100 }],
    letters: [],
  }, { width: 700 });
  const evNode = layout.nodes.find(n => n.id === 'e:l-pr')!;
  assert.equal(evNode.kind, 'event');
  assert.equal(evNode.column, 1);
  assert.equal(evNode.h, 28);
});
