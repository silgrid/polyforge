// render.test.ts — `pf watch --once`'s human snapshot, the Go watcher
// package's tests ported one for one (internal/polyforge/watcher:
// render_test.go 5, waitcall_test.go, landing_lock_test.go,
// uncounted_rewinds_render_test.go, w420_rewinds_render_test.go), plus the
// age and control-character edges of render.go.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GoRawJSON } from '../../../../packages/kernel/src/index.ts';
import { type protocol } from '../../../../packages/contract/index.ts';
import { formatOnce, stateLabel, StateQueued } from '../../src/verbs/watch/render.ts';
import { leaseKeysText } from '../../src/shared/wi.ts';
import { safeID } from '../../src/verbs/watch/decision.ts';

const T = { timeout: 5_000 };

function running(wi: string, step: string): protocol.WatchSnapshot {
  return {
    work_item: wi, known: true, events: null, last_seq: 0,
    execution: { workflow_status: 'running', current_step: step, steps: { [step]: { status: 'in_progress', started_at: '2026-10-12T10:00:00Z' } } },
  };
}
const ev = (seq: number, kind: string): protocol.EventEntry => ({ seq, kind, at: '2026-10-12T10:00:00Z' });
const now = new Date(Date.UTC(2026, 9, 12, 10, 4, 12));

test('watch shows the age of the active session but not a parked or finished step', T, () => {
  const s = running('wi_demo', 'build');
  const ex = s.execution!;
  ex.workflow_status = 'active';
  ex.steps!.build!.status = 'running';
  assert.match(formatOnce(s, now, 8), /^step: {7}build \(running 4m12s\)$/m);
  ex.workflow_status = 'needs_owner';
  assert.match(formatOnce(s, now, 8), /^step: {7}build \(running\)$/m);
  ex.workflow_status = 'active';
  ex.steps!.build!.status = 'done';
  assert.match(formatOnce(s, now, 8), /^step: {7}build \(done\)$/m);
});

test('TestOnceNamesTheWIBySlug', T, () => {
  const snap = running('wi_LRLfXwxPqtEw', 'grill');
  snap.slug = 'polyforge#140';
  assert.ok(formatOnce(snap, now, 8).startsWith('work item:  polyforge#140 (wi_LRLfXwxPqtEw)\n'));
  snap.slug = '';
  assert.ok(formatOnce(snap, now, 8).startsWith('work item:  wi_LRLfXwxPqtEw\n'));
  // and the step's age: 4m12s after its start
  assert.match(formatOnce(snap, now, 8), /^step: {7}grill \(in_progress, running 4m12s\)$/m);
});

test('the step line names a running age only while the step runs ("merge (done, running 2m18s)")', T, () => {
  const s = running('wi_1', 'merge');
  s.execution!.workflow_status = 'completed';
  s.execution!.steps!.merge!.status = 'done';
  assert.match(formatOnce(s, now, 8), /^step: {7}merge \(done\)$/m);
  // a blocked workflow parks its in_progress step: waiting on the owner, not running
  s.execution!.workflow_status = 'blocked';
  s.execution!.steps!.merge!.status = 'in_progress';
  assert.match(formatOnce(s, now, 8), /^step: {7}merge \(in_progress\)$/m);
  s.execution!.workflow_status = 'running';
  assert.match(formatOnce(s, now, 8), /^step: {7}merge \(in_progress, running 4m12s\)$/m);
});

test('TestSubmittedButUnregisteredWIShowsQueuedNotAnError', T, () => {
  const snap: protocol.WatchSnapshot = { work_item: 'wi_1', known: false, events: null, last_seq: 0 };
  const once = formatOnce(snap, new Date(), 8);
  assert.ok(once.includes('queued/preparing') && !once.toLowerCase().includes('error'), once);
  snap.known = true;
  snap.job = { status: 'running' };
  assert.equal(stateLabel(snap), StateQueued);
});

test('a running step shows no question: a step asks no one', T, () => {
  const snap = running('wi_1', 's1');
  snap.events = [ev(3, 'step_started')];
  const out = formatOnce(snap, new Date(), 8);
  assert.equal(stateLabel(snap), 'running');
  assert.ok(!out.includes('question') && !out.includes('needs input') && out.includes('step_started'), out);
});

test('the status line speaks the work item state words the queue shows: done and parked, never completed or blocked', T, () => {
  const snap = running('wi_1', 'merge');
  for (const [ws, want] of [['completed', 'done'], ['blocked', 'parked'], ['failed_gate', 'failed']]) {
    snap.execution!.workflow_status = ws;
    assert.equal(stateLabel(snap), want, ws);
    assert.match(formatOnce(snap, now, 0), new RegExp(`^status: {5}${want}$`, 'm'));
    // the workflow line is execution.json's own word
    assert.match(formatOnce(snap, now, 0), new RegExp(`^workflow: {3}${ws}$`, 'm'));
  }
  snap.execution!.workflow_status = 'running';
  for (const [hub, want] of [['done', 'done'], ['parked', 'parked'], ['failed', 'failed'], ['canceled', 'canceled'], ['paused', 'paused']]) {
    snap.hub_status = hub;
    assert.equal(stateLabel(snap), want, hub);
  }
});

test('TestHubStatusOutranksAStaleExecution', T, () => {
  const snap = running('wi_1', 's1');
  snap.hub_status = 'canceled';
  assert.equal(stateLabel(snap), 'canceled');
});

test('TestOnceShowsTheStepsWaitCalls', T, () => {
  const snap = running('wi_1', 'verification');
  snap.progress = { tool_calls: 12, wait_calls: 3, wait_seconds: 240 };
  assert.ok(formatOnce(snap, now, 0).includes('tool calls: 12\nwait calls: 3 (240s)\n'));
  snap.progress = { tool_calls: 12 };
  assert.ok(!formatOnce(snap, now, 0).includes('wait calls'));
});

test('TestLandingLockRender', T, () => {
  const snap: protocol.WatchSnapshot = {
    work_item: 'wi_q', slug: 'alpha#1', known: true, events: null, last_seq: 0,
    landing_lock: { state: 'waiting', keys: [{ repo: 'github.com/o/app', branch: 'epic/245', position: 3 }] },
  };
  let out = formatOnce(snap, new Date(), 5);
  assert.ok(out.includes('landing:    等待合入锁 #3'), out);
  assert.equal(leaseKeysText(snap.landing_lock), 'github.com/o/app (epic/245)');
  assert.ok(out.includes('github.com/o/app (epic/245)'), out);
  snap.landing_lock!.state = 'stale';
  snap.landing_lock!.age_ms = 20000;
  assert.ok(formatOnce(snap, new Date(), 5).includes('等待合入锁 #3（陈旧）'));
  snap.landing_lock = { state: 'unavailable' };
  out = formatOnce(snap, new Date(), 5);
  assert.ok(out.includes('锁状态不可用') && !out.includes('#0'), out);
  snap.landing_lock = { state: 'none' };
  assert.ok(!formatOnce(snap, new Date(), 5).includes('landing:'));
});

test('TestUncountedRewindsRenderApartInWatch', T, () => {
  const s: protocol.WatchSnapshot = {
    work_item: 'wi_1', known: false, events: null, last_seq: 0,
    execution: { workflow_status: 'running', current_step: 'merge', rewinds: { agent: 1, max_rewinds: 4, owner: 2, uncounted: 1, max_uncounted_rewinds: 2 } },
  };
  assert.ok(formatOnce(s, new Date(), 5).includes('rewinds:    agent 1/4 (max_rewinds), owner-initiated 2 (charged to no budget), lane-declared uncounted 1/2'));
  s.execution!.rewinds = { agent: 0, max_rewinds: 4, owner: 0, uncounted: 0, max_uncounted_rewinds: 2 };
  const out = formatOnce(s, new Date(), 5);
  assert.ok(!out.includes('uncounted') && !out.includes('rewinds:'), out);
});

test('TestW420OnceRendersTheRewindTallyApart', T, () => {
  const s: protocol.WatchSnapshot = {
    work_item: 'wi_1', known: false, events: null, last_seq: 0,
    execution: { workflow_status: 'running', current_step: 'plan', rewinds: { agent: 1, max_rewinds: 4, owner: 2, uncounted: 0, max_uncounted_rewinds: 0 } },
  };
  assert.ok(formatOnce(s, new Date(), 5).includes('rewinds:    agent 1/4 (max_rewinds), owner-initiated 2 (charged to no budget)'));
  s.execution!.rewinds = { agent: 0, max_rewinds: 4, owner: 0, uncounted: 0, max_uncounted_rewinds: 0 };
  assert.ok(!formatOnce(s, new Date(), 5).includes('rewinds:'));
});

test('render.go edges: ages, the 60-rune cut, safeID, the overlay event suffix, the latest events only', T, () => {
  const s: protocol.WatchSnapshot = {
    work_item: 'wi_1', holder_machine: 'm 1\x1b', known: true, last_seq: 9,
    job: { status: 'running', last_progress_ago_sec: 7325 },
    execution: { workflow_status: 'x'.repeat(70), current_step: 'build', steps: { build: { status: 'in_progress', started_at: '2026-10-12T10:04:12.5Z' } } },
    events: [ev(1, 'a'), ev(2, 'b'), { seq: 3, kind: 'override_set', at: 't', body: new GoRawJSON('{"step":"build","aspect":"models","value":"m1","operator":"u"}') }],
  };
  const out = formatOnce(s, now, 2);
  assert.match(out, /^holder: {5}m_1_$/m);
  assert.match(out, /^last signal: 2h02m ago$/m); // 7325 s
  // the workflow is not running (its status is the 70-x edge): the step line carries no running age
  assert.match(out, /^step: {7}build \(in_progress\)$/m);
  s.execution!.workflow_status = 'running';
  assert.match(formatOnce(s, now, 2), /^step: {7}build \(in_progress, running 0s\)$/m); // a start after now: 0s
  assert.match(out, new RegExp(`^workflow: {3}${'x'.repeat(60)}…$`, 'm'));
  assert.match(out, new RegExp(`^status: {5}${'x'.repeat(60)}…$`, 'm'));
  assert.ok(out.endsWith('events:\n  #2 2026-10-12T10:00:00Z b\n  #3 t override_set step=build aspect=models value=m1 by=u\n'), out);
  assert.equal(safeID('a'.repeat(100)).length, 80);
  assert.equal(safeID('p#1 (x)'), 'p#1__x_');
});
