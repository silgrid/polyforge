// carries: v0.3.0/client/src/renderer/workflow-model.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewChecklist, rewindEdges, simulationTrace, timeline } from '../src/renderer/workflow-model.ts';
import type { SimEvent, SimRun } from '../src/renderer/workflow-model.ts';

const run = (timeline: SimEvent[], extra: Partial<SimRun> = {}): SimRun => ({
  name: 'case', file: '', auto: '', ok: true, error: '', final: 'completed', steps: [], asks: 0, rewinds: 0, timeline,
  expect: null, mismatches: [], ...extra,
});

test('rewind edges come from gates with on_fail; a non-gate or a gate without a target has none', () => {
  assert.deepEqual(rewindEdges([
    { id: 'build', gate: false, on_fail: '' },
    { id: 'review', gate: true, on_fail: 'build' },
    { id: 'sync', gate: true, on_fail: '' },
    { id: 'merge', gate: false, on_fail: 'sync' },
  ]), [{ from: 'review', to: 'build' }]);
});

const gateFails: SimEvent[] = [
  { seq: 1, kind: 'step_start', step: 'draft', round: 1, resume: false },
  { seq: 2, kind: 'handoff', step: 'draft', status: 'done' },
  { seq: 3, kind: 'step_start', step: 'check', round: 1, resume: false },
  { seq: 4, kind: 'handoff', step: 'check', status: 'fail', summary: 'tests red' },
  { seq: 5, kind: 'rewind', step: 'check', target: 'draft', count: 1, max: 2, class: 'charged' },
  { seq: 6, kind: 'step_start', step: 'draft', round: 2, resume: true },
  { seq: 7, kind: 'handoff', step: 'draft', status: 'done' },
  { seq: 8, kind: 'step_start', step: 'check', round: 2, resume: false },
  { seq: 9, kind: 'ask', step: 'check', who: 'owner', why: 'Which layout?', answer: 'compact' },
  { seq: 10, kind: 'step_start', step: 'check', round: 3, resume: true },
  { seq: 11, kind: 'handoff', step: 'check', status: 'done' },
  { seq: 12, kind: 'skipped', step: 'publish', reason: 'skip' },
  { seq: 13, kind: 'wrap', step: '', status: 'completed' },
];

test('a timeline gives each dispatch a column on its step\'s lane, with what happened before the next dispatch', () => {
  const view = timeline(run(gateFails), ['draft', 'check', 'publish']);
  assert.deepEqual(view.lanes, ['draft', 'check', 'publish']);
  assert.deepEqual(view.columns.map(column => [column.step, column.round, column.resume, column.status, column.marks.map(mark => mark.kind)]), [
    ['draft', 1, false, 'done', []],
    ['check', 1, false, 'fail', ['rewind']],
    ['draft', 2, true, 'done', []],
    ['check', 2, false, undefined, ['ask']],
    ['check', 3, true, 'done', []],
    ['publish', undefined, undefined, undefined, ['skipped']],
  ]);
  assert.equal(view.final, 'completed');
  // A step the lane does not declare (an older run) still gets its own lane, after the declared ones.
  assert.deepEqual(timeline(run([{ seq: 1, kind: 'step_start', step: 'gone', round: 1 }]), ['draft']).lanes, ['draft', 'gone']);
});

test('a simulation trace names the steps it ran, where a person was asked, and the rewinds it took', () => {
  const trace = simulationTrace(run([...gateFails, { seq: 14, kind: 'protected_stop', step: 'publish', who: 'owner', why: 'confirm' },
    // A landing-lock re-entry (WFG handoff §4 D1) is no gate rewind.
    { seq: 15, kind: 'rewind', step: '', target: 'draft', count: 1, max: 2, class: 'landing', reason: 'lease lost' }]));
  assert.deepEqual([...trace.visited], ['draft', 'check']);
  assert.deepEqual([...trace.asks], ['check', 'publish']);
  assert.deepEqual(trace.rewinds, [{ from: 'check', to: 'draft' }]);
  assert.deepEqual([...trace.skipped], ['publish']);
});

test('the publish checklist shows every script in full and each high-risk key, scripts first; any item missing its text says so', () => {
  const items = reviewChecklist([
    { kind: 'key', key: 'hub.verbs', step: 'review', file: 'workflow.yaml', line: 9, path: 'steps[1](review).hub.verbs', value: 'remember' },
    { kind: 'script', path: 'scripts/lint.py', sha256: 'ab12', size: 9, referenced_by: [{ step: 'check', via: 'skill.commands' }] },
    { kind: 'key', key: 'exclusive', step: '', file: 'workflow.yaml', line: 3, path: 'exclusive', value: 'true' },
    { kind: 'script', path: 'scripts/gone.py', sha256: 'cd34', size: 3, referenced_by: [] },
    // The publish preview carries a script's text itself (WFS §2.7).
    { kind: 'script', path: 'scripts/own.py', sha256: 'ef56', size: 4, referenced_by: [{ step: 'check', via: 'definition' }], text: 'own\n' },
  ], [{ path: 'scripts/lint.py', text: 'print(1)\n' }]);
  assert.deepEqual(items.map(item => [item.id, item.kind, item.title, item.content ?? null]), [
    ['script:scripts/gone.py', 'script', 'scripts/gone.py', null],
    ['script:scripts/lint.py', 'script', 'scripts/lint.py', 'print(1)\n'],
    ['script:scripts/own.py', 'script', 'scripts/own.py', 'own\n'],
    ['key:exclusive:', 'key', 'exclusive = true', null],
    ['key:hub.verbs:review', 'key', 'review · hub.verbs = remember', null],
  ]);
  assert.equal(items[0].detail, '未被任何步骤引用');
  assert.equal(items[1].detail, '引用：check（skill.commands）');
  assert.equal(items[4].detail, 'workflow.yaml 第 9 行 · steps[1](review).hub.verbs');
});
