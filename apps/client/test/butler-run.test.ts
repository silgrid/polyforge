// carries: apps/client/src/renderer/lane-graph.ts, apps/client/src/renderer/butler-client.ts, apps/client/src/renderer/RunPane.tsx, apps/client/src/renderer/settings/SettingsButler.tsx, apps/client/test/butler-run.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { laneGraph } from '../src/renderer/lane-graph.ts';
import { butlerAttention, butlerRow, butlerStateLine, butlerView, openQuestions, runView } from '../src/renderer/butler-client.ts';
import type { RunLaneStep } from '../src/renderer/butler-client.ts';

const step = (id: string, extra: Partial<RunLaneStep> = {}): RunLaneStep =>
  ({ id, gate: false, on_fail: '', rewind_only: false, skippable: false, human_mergeable: false, ...extra });
// A lane shaped like a development lane, named neutrally: a gate with a fixup step after it, later gates back to `a`.
const lane = [step('a'), step('b', { gate: true, on_fail: 'a' }), step('b-fix', { gate: true, on_fail: 'a', fixup_only: true }), step('c'),
  step('d', { gate: true, on_fail: 'a' }), step('e', { skippable: true }), step('f')];

test('a lane lays out its main line in order and a fixup step under the gate before it', { timeout: 5000 }, () => {
  const graph = laneGraph(lane, { runs: { a: 2, b: 2 }, currentStep: 'b', skipped: ['e'], rewinds: [{ from: 'b', to: 'a', count: 1 }] });
  const main = graph.nodes.filter(node => !node.branch).map(node => node.id);
  assert.deepEqual(main, ['a', 'b', 'c', 'd', 'e', 'f']);
  const fix = graph.nodes.find(node => node.id === 'b-fix')!;
  const gate = graph.nodes.find(node => node.id === 'b')!;
  assert.equal(fix.branch, true);
  assert.ok(fix.y > gate.y && fix.x >= gate.x, 'the fixup step sits under its gate');
  assert.deepEqual(graph.nodes.map(node => [node.id, node.state, node.runs]), [
    ['a', 'ran', 2], ['b', 'current', 2], ['b-fix', 'idle', 0], ['c', 'idle', 0], ['d', 'idle', 0], ['e', 'skipped', 0], ['f', 'idle', 0]]);
  assert.ok(graph.forward.some(edge => edge.from === 'b' && edge.to === 'b-fix' && edge.branch));
  assert.ok(!graph.forward.some(edge => edge.to === 'b-fix' && !edge.branch), 'the main line skips the fixup step');
});

test('every declared rewind is drawn; the taken ones carry their count, an undeclared taken one is added', { timeout: 5000 }, () => {
  const graph = laneGraph(lane, { runs: {}, skipped: [], rewinds: [{ from: 'b', to: 'a', count: 1 }, { from: 'f', to: 'c', count: 2 }] });
  const edges = graph.rewinds.map(edge => [edge.from, edge.to, edge.count, edge.taken]).sort();
  assert.deepEqual(edges, [['b', 'a', 1, true], ['b-fix', 'a', 0, false], ['d', 'a', 0, false], ['f', 'c', 2, true]].sort());
  // Nested arcs: the longer one rides higher (a smaller label y).
  const short = graph.rewinds.find(edge => edge.from === 'b')!;
  const long = graph.rewinds.find(edge => edge.from === 'd')!;
  assert.ok(long.labelY < short.labelY);
  assert.ok(graph.rewinds.every(edge => edge.labelY > 0), 'arcs stay inside the box');
});

test('the uncounted re-entry runs under the main line from exit back to enter', { timeout: 5000 }, () => {
  const graph = laneGraph(lane, { runs: {}, skipped: [], rewinds: [], reentry: { enter: 'c', exit: 'f', count: 1 } });
  assert.equal(graph.reentry?.from, 'f');
  assert.equal(graph.reentry?.count, 1);
  const main = graph.nodes.find(node => node.id === 'a')!;
  assert.ok(graph.reentry!.labelY > main.y + main.h);
  assert.ok(graph.height > graph.reentry!.labelY);
  assert.equal(laneGraph(lane, { runs: {}, skipped: [], rewinds: [], reentry: { enter: 'f', exit: 'c', count: 0 } }).reentry, undefined);
});

test('the run view keeps what it can check and drops the rest', { timeout: 5000 }, () => {
  const view = runView({ run: {
    wi: 'wi_1', slug: 'p#1', profile: 'default', status: 'running', currentStep: 'b',
    lane: { name: 'x', max_rewinds: 2, steps: [{ id: 'a' }, { id: 'b', gate: true, on_fail: 'a' }, { id: '../bad' }],
      landing_lock: { enter: 'a', exit: 'b' }, uncounted_rewinds: { max: 2 } },
    runs: { a: 2, b: 1, 'bad id': 3 }, skipped: ['a', 7], rewinds: [{ from: 'b', to: 'a', count: 1 }, { from: 'b', to: 'a' }],
    counts: { rewinds: 1, uncounted: 0, fixups: 0 }, rounds: [{ round: 1, steps: [{ step: 'a', status: 'done', durationMs: 60000 }] }, { round: 0 }],
    overrides: { b: { by: '张三', at: '2026-12-08T13:20:00Z' }, c: { by: '' } }, logTail: ['x', 3],
  } }, 'wi_1');
  assert.ok(view);
  assert.deepEqual(view.lane.steps.map(item => item.id), ['a', 'b']);
  assert.deepEqual(view.runs, { a: 2, b: 1 });
  assert.deepEqual(view.skipped, ['a']);
  assert.equal(view.rewinds.length, 1);
  assert.equal(view.rounds.length, 1);
  assert.deepEqual(Object.keys(view.overrides), ['b']);
  assert.deepEqual(view.logTail, ['x']);
  assert.equal(view.lane.uncounted_rewinds?.max, 2);
  assert.equal(runView({ run: { wi: 'wi_2' } }, 'wi_1'), null);
});

test('the button counts each pending question and each butler that is not running', { timeout: 5000 }, () => {
  const { rows } = butlerView({ handoverThreshold: 600000, rows: [
    { cell: 'default', project: 'alpha', state: 'running', generation: 3, context: { used: 312000, threshold: 600000 },
      pending: [{ id: 'q1', at: '2026-12-08T09:52:00Z', title: '选哪个？', options: [{ id: 'a', label: '按建议', recommended: true }] },
        { id: 'q2', at: 'not a time', title: '丢弃' }] },
    { cell: 'default', project: 'beta', state: 'no-model', generation: 0, pending: [] },
    { cell: 'default', project: 'gamma', state: 'bogus', pending: [] },
  ] });
  assert.deepEqual(rows.map(row => row.project), ['alpha', 'beta']);
  assert.equal(rows[0].pending.length, 1);
  assert.equal(butlerAttention(rows), 2);
});

test('a question answered while the butler\'s turn runs keeps its answer and no longer counts for the owner', { timeout: 5000 }, () => {
  const { rows } = butlerView({ rows: [{ cell: 'default', project: 'alpha', state: 'running', generation: 1, pending: [
    { id: 'q1', at: '2026-12-08T09:52:00Z', title: '选哪个？', options: [], answered: { reply: '选项 a「按建议」', at: '2026-12-08T09:53:00Z' } },
    { id: 'q2', at: '2026-12-08T09:54:00Z', title: '还有一件', options: [], answered: { reply: '', at: 'never' } },
  ] }] });
  assert.deepEqual(rows[0].pending.map(item => item.answered), [{ reply: '选项 a「按建议」', at: '2026-12-08T09:53:00Z' }, undefined]);
  assert.deepEqual(openQuestions(rows[0]).map(item => item.id), ['q2']);
  assert.equal(butlerAttention(rows), 1);
});

test('a butler row takes the cell and project names the host takes, and drops the others', { timeout: 5000 }, () => {
  const row = (cell: string, project: string) => ({ cell, project, state: 'running', generation: 1, pending: [] });
  const view = butlerView({ rows: [row('default', 'Shop_v2.web'), row('Default', 'x'), row('default', '.hidden'), row('default', 'a b')] });
  assert.deepEqual(view.rows.map(item => `${item.cell}/${item.project}`), ['default/Shop_v2.web']);
});

test('a butler waiting for its AIHub says so', { timeout: 5000 }, () => {
  const plain = { cell: 'gmi', project: 'shop', state: 'running', generation: 1, pending: [] };
  const gated = butlerRow({ ...plain, hub: { waiting: true, current: '0.3.0-rc.1', required: '0.3.0-rc.4' } });
  assert.deepEqual(gated?.hub, { waiting: true, current: '0.3.0-rc.1', required: '0.3.0-rc.4' });
  const line = butlerStateLine(gated!);
  assert.ok(line.includes('等待 AIHub 升级'), line);
  assert.ok(line.includes('0.3.0-rc.1') && line.includes('0.3.0-rc.4'), line);

  // An AIHub that reports no version is shown as such, not as an empty version.
  const silent = butlerRow({ ...plain, hub: { waiting: true, current: null, required: '0.3.0-rc.4' } });
  const quiet = butlerStateLine(silent!);
  assert.ok(quiet.includes('等待 AIHub 升级') && quiet.includes('未报告') && quiet.includes('0.3.0-rc.4'), quiet);

  // No hub, or one the host did not write, leaves the ordinary label.
  for (const hub of [undefined, { waiting: false, current: '0.3.0-rc.1', required: '0.3.0-rc.4' }, { waiting: true, current: '0.3.0-rc.1' }, 'waiting']) {
    const row = butlerRow(hub === undefined ? plain : { ...plain, hub });
    assert.equal(row?.hub, undefined, JSON.stringify(hub));
    const text = butlerStateLine(row!);
    assert.ok(!text.includes('等待 AIHub 升级'), text);
    assert.ok(text.includes('管家运行中'), text);
  }
});
