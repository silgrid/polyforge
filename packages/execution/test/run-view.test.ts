// carries: packages/execution/src/run-view.ts
// The run detail composed from a watch snapshot and the lane: runs, rounds, rewinds, counts and overrides.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LedgerEntry } from '../src/guard/model.ts';
import { runView } from '../src/run-view.ts';

const item = { id: 'wi_1', slug: 'alpha#1', project: 'alpha', goal: '修登录', bundle: 'dev' };
const show = { name: 'dev', max_rewinds: 2, landing_lock: { enter: 'sync', exit: 'merge' }, uncounted_rewinds: { reason_contains: 'base moved', max: 2 },
  steps: [{ id: 'build', gate: false, on_fail: '' }, { id: 'review', gate: true, on_fail: 'build' },
    { id: 'fixup', gate: true, on_fail: 'build', fixup_only: true }, { id: 'merge', skippable: true }] };
const header = { lane: 'dev', steps: [...show.steps.map(({ id }) => ({ id, run: 'session' })), { id: 'update', run: 'tool:sync' }] };
const event = (at: string, body: LedgerEntry['change']) => ({ at: `2026-12-08T10:${at}Z`, kind: body.kind, body });
const opened = event('00:00', { kind: 'run.opened', lane: { project: item.project, header }, settings: {} });
const events = (...changes: ReturnType<typeof event>[]) => [opened, ...changes].map((change, i) => ({ seq: i + 1, ...change }));
const snapshot = {
  known: true, work_item: 'wi_1', holder_machine: 'm1',
  execution: { workflow_status: 'running', current_step: 'build', updated_at: '2026-12-08T10:40:00Z',
    overrides: { merge: { skip: true } },
    declared_steps: [{ id: 'build', on_fail: null, skippable: false }, { id: 'review', on_fail: 'build', skippable: false }] },
  events: events(
    event('00:00', { kind: 'step.started', step: 'build', session: 's1' }),
    event('20:00', { kind: 'step.handed_off', session: 's1' }),
    event('20:00', { kind: 'decision', action: 'next', target: 'review', why: 'ready' }),
    event('20:00', { kind: 'step.started', step: 'review', session: 's2' }),
    event('29:00', { kind: 'step.handed_off', session: 's2' }),
    event('29:30', { kind: 'decision', action: 'rework', target: 'build', why: '缺回退测试' }),
    event('30:00', { kind: 'step.started', step: 'build', session: 's3' }),
    event('35:00', { kind: 'run.settings', settings: {} }),
  ),
};

test('runs, rounds, rewinds and counts follow the event log; the lane comes from its show document', { timeout: 5_000 }, () => {
  const view = runView(item, 'default', snapshot, show, Date.parse('2026-12-08T10:40:00Z'))!;
  assert.equal(view.wi, 'wi_1');
  assert.equal(view.currentStep, 'build');
  assert.equal(view.startedAt, '2026-12-08T10:00:00Z');
  assert.deepEqual(view.runs, { build: 2, review: 1 });
  assert.deepEqual(view.rewinds, [{ from: 'review', to: 'build', count: 1 }]);
  assert.deepEqual(view.counts, { rewinds: 1, uncounted: 0, fixups: 0 });
  assert.deepEqual(view.skipped, ['merge']);
  assert.deepEqual(view.rounds, [
    { round: 1, steps: [{ step: 'build', status: 'done', durationMs: 20 * 60_000 }, { step: 'review', status: 'failed_gate', durationMs: 9 * 60_000, reason: '缺回退测试' }] },
    { round: 2, steps: [{ step: 'build', status: 'in_progress', durationMs: 10 * 60_000 }] },
  ]);
  const lane = view.lane as { name: string; max_rewinds: number; steps: { id: string; fixup_only?: boolean }[]; landing_lock: unknown; uncounted_rewinds: unknown };
  assert.equal(lane.name, 'dev');
  assert.deepEqual(lane.steps.map(step => step.id), ['build', 'review', 'fixup', 'merge']);
  assert.equal(lane.steps[2].fixup_only, true);
  assert.deepEqual(lane.landing_lock, { enter: 'sync', exit: 'merge' });
  assert.deepEqual(lane.uncounted_rewinds, { max: 2 });
  assert.deepEqual(view.overrides, { merge: { by: 'pf override', at: '2026-12-08T10:40:00Z' } });
  assert.match((view.logTail as string[]).at(-3)!, /\[review\] decision rework → build 缺回退测试/);
});

test('session failures, parking and tool results close dispatches without charging a rework', () => {
  const view = runView(item, 'default', { ...snapshot, events: events(
    event('00:00', { kind: 'step.started', step: 'build', session: 'first' }),
    event('01:00', { kind: 'step.ended', session: 'first', cause: 'station_restart' }),
    event('02:00', { kind: 'step.started', step: 'build', session: 'second' }),
    event('03:00', { kind: 'step.overtime', session: 'second' }),
    event('04:00', { kind: 'step.started', step: 'build', session: 'third' }),
    event('05:00', { kind: 'step.handed_off', session: 'third' }),
    event('06:00', { kind: 'decision', action: 'park', why: 'ask owner' }),
    event('07:00', { kind: 'run.resumed' }),
    event('08:00', { kind: 'tool.started', step: 'update', tool: 'sync' }),
    event('09:00', { kind: 'tool.done', tool: 'sync', cause: 'conflict' }),
    event('10:00', { kind: 'tool.started', step: 'update', tool: 'sync' }),
    event('11:00', { kind: 'tool.done', tool: 'sync' }),
    event('12:00', { kind: 'decision', action: 'done', why: 'complete' }),
  ) }, show)!;
  assert.deepEqual(view.runs, { build: 3, update: 2 });
  assert.deepEqual(view.rewinds, []);
  assert.deepEqual(view.rounds, [{ round: 1, steps: [
    { step: 'build', status: 'interrupted', reason: 'station_restart', durationMs: 60000 },
    { step: 'build', status: 'incomplete', reason: 'step.overtime', durationMs: 60000 },
    { step: 'build', status: 'blocked', reason: 'ask owner', durationMs: 60000 },
    { step: 'update', status: 'incomplete', reason: 'conflict', durationMs: 60000 },
    { step: 'update', status: 'done', durationMs: 60000 },
  ] }]);
});

test('charged decisions aggregate by edge; a terminal failure is not another rewind', () => {
  const view = runView(item, 'default', { ...snapshot, events: events(
    ...['one', 'two'].flatMap(session => [
      event('00:00', { kind: 'step.started', step: 'review', session }),
      event('01:00', { kind: 'step.handed_off', session }),
      event('02:00', { kind: 'decision', action: 'rework', target: 'build', why: 'not ready' }),
    ]),
    event('03:00', { kind: 'step.started', step: 'fixup', session: 'last' }),
    event('04:00', { kind: 'step.handed_off', session: 'last' }),
    event('05:00', { kind: 'decision', action: 'fail', why: 'not fixed' }),
  ) }, show)!;
  assert.deepEqual(view.rewinds, [{ from: 'review', to: 'build', count: 2 }]);
  assert.deepEqual(view.counts, { rewinds: 2, uncounted: 0, fixups: 1 });
  assert.deepEqual((view.rounds as unknown[]).at(-1), { round: 3, steps: [
    { step: 'fixup', status: 'incomplete', reason: 'not fixed', durationMs: 60000 },
  ] });
});

test('without a lane document the capsule\'s declared steps stand in; no execution here is no run', { timeout: 5_000 }, () => {
  const view = runView(item, 'default', snapshot, undefined)!;
  assert.deepEqual((view.lane as { steps: unknown[] }).steps, [
    { id: 'build', gate: false, on_fail: '', rewind_only: false, skippable: false, human_mergeable: false },
    { id: 'review', gate: true, on_fail: 'build', rewind_only: false, skippable: false, human_mergeable: false }]);
  assert.equal(runView(item, 'default', { known: false }, show), undefined);
  assert.equal(runView(item, 'default', undefined, show), undefined);
});
