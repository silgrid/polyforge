// carries: packages/execution/src/run-view.ts
// The run detail composed from a watch snapshot and the lane: runs, rounds, rewinds, counts and overrides.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runView } from '../src/run-view.ts';

const item = { id: 'wi_1', slug: 'alpha#1', project: 'alpha', goal: '修登录', bundle: 'dev' };
const show = { name: 'dev', max_rewinds: 2, landing_lock: { enter: 'sync', exit: 'merge' }, uncounted_rewinds: { reason_contains: 'base moved', max: 2 },
  steps: [{ id: 'build', gate: false, on_fail: '' }, { id: 'review', gate: true, on_fail: 'build' },
    { id: 'fixup', gate: true, on_fail: 'build', fixup_only: true }, { id: 'merge', skippable: true }] };
const event = (at: string, kind: string, body: Record<string, unknown>) => ({ at: `2026-12-08T10:${at}Z`, kind, body });
const snapshot = {
  known: true, work_item: 'wi_1', holder_machine: 'm1',
  execution: { workflow_status: 'running', current_step: 'build', updated_at: '2026-12-08T10:40:00Z',
    rewinds: { agent: 1, owner: 0, uncounted: 0, max_rewinds: 2, max_uncounted_rewinds: 2 },
    overrides: { merge: { skip: true } },
    declared_steps: [{ id: 'build', on_fail: null, skippable: false }, { id: 'review', on_fail: 'build', skippable: false }] },
  events: [
    event('00:00', 'step_started', { step: 'build', resume: false }), event('20:00', 'step_done', { step: 'build' }),
    event('20:00', 'step_started', { step: 'review', resume: false }), event('29:00', 'gate_verdict', { step: 'review' }),
    event('29:00', 'rewind', { gate: 'review', target: 'build', reason: '缺回退测试' }),
    event('30:00', 'step_started', { step: 'build', resume: false }), event('35:00', 'step_started', { step: 'build', resume: true }),
  ],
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
  assert.match((view.logTail as string[]).at(-3)!, /\[review\] rewind 缺回退测试/);
});

test('without a lane document the capsule\'s declared steps stand in; no execution here is no run', { timeout: 5_000 }, () => {
  const view = runView(item, 'default', snapshot, undefined)!;
  assert.deepEqual((view.lane as { steps: unknown[] }).steps, [
    { id: 'build', gate: false, on_fail: '', rewind_only: false, skippable: false, human_mergeable: false },
    { id: 'review', gate: true, on_fail: 'build', rewind_only: false, skippable: false, human_mergeable: false }]);
  assert.equal(runView(item, 'default', { known: false }, show), undefined);
  assert.equal(runView(item, 'default', undefined, show), undefined);
});
