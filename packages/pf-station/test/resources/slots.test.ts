// slots.test.ts — the Host's two-level job slots and the heavy-run admission (polyforge#286 dev.29 E4; Go:
// internal/polyforge/daemon/hostslots.go, verifyqueue.go). Go tests ported by name: hostslots_test.go,
// w286_unbound_cell_test.go (TestW286ClosedCellTakesNoTurn), w371_verify_queue_test.go, w393_admission_order_test.go.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import type { driver } from '@polyforge/pf-engine/seams';
import { defaultMaxConcurrentBars } from '../../../settings/src/index.ts';
import { HostSlots, JobQueue, SETTLE_MS, VerifyQueue, cellAdmission, nextTurn, readLoadAvg, type SlotCell } from '@polyforge/pf-station/resources';

const T = { timeout: 20_000 };

/** Go slotCell: a bare Cell — a profile and a queue (nothing running). */
async function slotCell(profile: string, max: number, ...wis: string[]): Promise<SlotCell & { disabled: string }> {
  const q = new JobQueue(max, () => new Set());
  for (const wi of wis) await q.enqueue({ workItemID: wi });
  const c = { disabled: '', q, profile: () => profile, executionDisabled: () => c.disabled };
  return c;
}

test('TestHostSlotsBoundTheSumAndRoundRobin', T, async () => {
  const def = await slotCell('default', 4, 'wi_d1', 'wi_d2', 'wi_d3');
  const alpha = await slotCell('alpha', 1, 'wi_a1', 'wi_a2');
  const empty = await slotCell('beta', 4);
  const s = new HostSlots(3, () => [def, alpha, empty]);
  assert.equal(s.take(def), null, "default jumped alpha's turn");
  assert.equal(s.take(alpha)?.workItemID, 'wi_a1');
  assert.equal(s.take(alpha), null, "alpha's own ceiling of 1 was passed");
  assert.notEqual(s.take(def), null, 'default must start once alpha is full');
  assert.equal(s.take(empty), null, 'an empty Cell started something');
  assert.notEqual(s.take(def), null, "default's second start (sum 3 = ceiling)");
  assert.equal(s.take(def), null, 'the Host ceiling 3 was passed');
  s.setMax(1);
  assert.equal(s.max(), 1);
  assert.equal(def.q.busy() + alpha.q.busy(), 3, 'lowering the ceiling touched running work');
  assert.equal(s.take(def), null, 'no new start above a lowered ceiling');
});

// Go TestTasksTakeNoExecutionSlot (the slot half): the Host and Cell counts are jobs only — HostSlots has no task
// term at all; the task bound itself is the Host's (E6/E8).
test('TestTasksTakeNoExecutionSlot', T, async () => {
  const def = await slotCell('default', 4, 'wi_d1', 'wi_d2');
  const alpha = await slotCell('alpha', 1, 'wi_a1');
  const s = new HostSlots(4, () => [def, alpha]);
  assert.equal(s.take(alpha)?.workItemID, 'wi_a1');
  assert.equal(def.q.busy() + alpha.q.busy(), 1);
  s.setMax(2);
  assert.notEqual(s.take(def), null, "default's job must start and take the Host ceiling of 2");
  assert.equal(s.take(def), null);
});

test('TestNextTurn', T, () => {
  const cases: Array<[string[], string, string]> = [
    [[], 'x', ''],
    [['alpha', 'default'], '', 'alpha'],
    [['alpha', 'default'], 'alpha', 'default'],
    [['alpha', 'default'], 'default', 'alpha'],
    [['default'], 'default', 'default'],
  ];
  for (const [startable, last, want] of cases) assert.equal(nextTurn(startable, last), want, `nextTurn(${startable}, ${last})`);
});

test('TestW286ClosedCellTakesNoTurn', T, async () => {
  const alpha = await slotCell('alpha', 4, 'wi_a1');
  alpha.disabled = 'no workspace mapped';
  const beta = await slotCell('beta', 4, 'wi_b1', 'wi_b2');
  const s = new HostSlots(4, () => [alpha, beta]);
  for (let i = 0; i < 2; i++) assert.notEqual(s.take(beta), null, `start ${i + 1}: the open Cell waited for a closed Cell's turn`);
  assert.equal(alpha.q.lenPending(), 1, "a closed Cell's queue must be kept");
});

// ---- the heavy-run admission ---------------------------------------------------------------------------------------

/** Go admitted: the ticket is granted (state [0, ""]), and ready() has settled. */
async function admitted(t: driver.AdmissionTicket): Promise<boolean> {
  const [pos, reason] = t.state();
  const settled = await Promise.race([t.ready().then(() => true), new Promise<boolean>((r) => setImmediate(() => r(false)))]);
  assert.equal(settled, pos === 0 && reason === '', `state ${pos} ${reason} disagrees with ready()`);
  return settled;
}

test('TestVerifyQueueGatesAndOrder', T, async () => {
  let load: number | null = 20;
  const q = new VerifyQueue(1, 8, { load: () => load });
  const base = Date.UTC(2026, 10, 7, 12, 0, 0);
  const at = (ms: number) => new Date(base + ms);
  const a = q.enter({ wi: 'wi_a', priority: 'normal', since: at(0) });
  assert.ok(await admitted(a), 'the first run is admitted whatever the load');
  const low = q.enter({ wi: 'wi_low', priority: 'low', since: at(-3600_000) });
  const late = q.enter({ wi: 'wi_late', priority: 'high', since: at(120_000) });
  const early = q.enter({ wi: 'wi_early', priority: 'high', since: at(60_000) });
  for (const [t, pos] of [[early, 1], [late, 2], [low, 3]] as const) {
    const [p, reason] = t.state();
    assert.equal(p, pos);
    assert.equal(reason, 'heavy-run slots full (1/1 running)');
    assert.equal(await admitted(t), false);
  }
  assert.ok(q.queuedFor('wi_low') && !q.queuedFor('wi_a'));
  const w = q.waiting('wi_late');
  assert.equal(w?.position, 2);
  assert.equal(w?.since.getTime(), at(120_000).getTime());
  // a raise of the slots: the load gate now holds (a run is running and the load is above the threshold)
  q.setLimits(3, 8);
  assert.equal(await admitted(early), false);
  assert.equal(early.state()[1], 'load 20.00 at or above the threshold 8');
  // an unreadable load ignores the gate: the head two are admitted
  load = null;
  q.tick();
  assert.ok(await admitted(early));
  assert.ok(await admitted(late));
  assert.equal(await admitted(low), false);
  a.release();
  assert.ok(await admitted(low), 'a released slot admits the next run');
  const b = q.enter({ wi: 'wi_b' });
  assert.equal(await admitted(b), false, 'slots full');
  b.release();
  assert.equal(q.queuedFor('wi_b'), false, 'a released queued ask leaves the queue');
  b.release(); // idempotent
});

// Go TestQueuedVerificationHoldsNoSlot (the queue half): the status face shows the queued run; the job-slot side is
// E6's occupiedSlots, which reads queuedFor.
test('TestQueuedVerificationHoldsNoSlot', T, async () => {
  const q = new VerifyQueue(0, 0, { load: () => 0 });
  q.setLimits(1, 1000);
  const filler = q.enter({ wi: 'wi_other' });
  assert.ok(await admitted(filler));
  const since = new Date(Date.UTC(2026, 10, 7, 12, 0, 0, 123));
  const tk = cellAdmission(q).enter({ wi: 'wi_q', step: 'verification', since });
  assert.equal(await admitted(tk), false);
  assert.ok(q.queuedFor('wi_q'));
  assert.deepEqual(q.statusFace('wi_q'), { position: 1, reason: 'heavy-run slots full (1/1 running)', since: '2026-11-07T12:00:00Z' });
  assert.equal(q.statusFace('wi_other'), null);
  filler.release();
  assert.ok(await admitted(tk));
  assert.equal(q.queuedFor('wi_q'), false);
  tk.release();
});

// Go TestReloadAppliesVerifyKeysLive (the queue half): 0 = the resource defaults (one slot per 16 CPUs, cores-4)
test('TestReloadAppliesVerifyKeysLive', T, async () => {
  let now = Date.UTC(2026, 11, 7, 9, 0, 0);
  const q = new VerifyQueue(1, 1000, { load: () => 0, now: () => new Date(now) });
  const t1 = q.enter({ wi: 'wi_1' });
  const t2 = q.enter({ wi: 'wi_2' });
  assert.equal(await admitted(t2), false);
  q.setLimits(0, 0);
  now += SETTLE_MS;
  q.tick();
  const n = defaultMaxConcurrentBars();
  if (n === 1) assert.equal(t2.state()[1], 'heavy-run slots full (1/1 running)');
  else assert.ok(await admitted(t2), `the default ${n} slots admit the second run`);
  for (const t of [t1, t2]) t.release();
});

test('a further run waits SETTLE_MS after an admission while another runs', T, async () => {
  let now = Date.UTC(2026, 11, 7, 9, 0, 0);
  let load: number | null = 1;
  const q = new VerifyQueue(3, 10, { load: () => load, now: () => new Date(now) });
  const a = q.enter({ wi: 'wi_a' });
  assert.ok(await admitted(a), 'the only run starts at once');
  const b = q.enter({ wi: 'wi_b' });
  assert.equal(await admitted(b), false, 'the load is below the gate, but the first run has not shown in it yet');
  assert.equal(b.state()[1], 'load settling after the last start (60 s left)');
  now += 30_000;
  q.tick();
  assert.equal(await admitted(b), false);
  assert.equal(b.state()[1], 'load settling after the last start (30 s left)');
  now += 30_000;
  q.tick();
  assert.ok(await admitted(b), 'admitted once the settle has passed and the load is below the gate');
  const c = q.enter({ wi: 'wi_c' });
  now += SETTLE_MS;
  load = 12;
  q.tick();
  assert.equal(c.state()[1], 'load 12.00 at or above the threshold 10');
  a.release();
  assert.equal(await admitted(c), false);
  b.release();
  assert.ok(await admitted(c), 'nothing runs: the next run starts at once');
  load = null;
  const d = q.enter({ wi: 'wi_d' });
  assert.ok(await admitted(d), 'an unreadable load ignores the settle as it does the gate');
  c.release();
  d.release();
});

test('TestAdmissionHighRunGoesAheadOfEarlierQueued', T, async () => {
  const q = new VerifyQueue(1, 100, { load: () => 0 });
  const base = Date.UTC(2026, 10, 8, 3, 13, 0);
  const run = q.enter({ wi: 'wi_run', priority: 'normal', since: new Date(base - 3600_000) });
  assert.ok(await admitted(run));
  const all: driver.AdmissionTicket[] = [];
  for (let i = 0; i < 6; i++) all.push(q.enter({ wi: `wi_n${i}`, priority: 'normal', since: new Date(base + i * 4 * 60_000) }));
  const high = q.enter({ wi: 'wi_high', priority: 'high', since: new Date(base + 37 * 60_000) });
  all.unshift(high);
  assert.deepEqual(all.map((t) => t.state()[0]), [1, 2, 3, 4, 5, 6, 7]);
  run.release();
  const admittedNow = [];
  for (const t of all) admittedNow.push(await admitted(t));
  assert.deepEqual(admittedNow, [true, false, false, false, false, false, false]);
  assert.deepEqual(all.slice(1).map((t) => t.state()[0]), [1, 2, 3, 4, 5, 6]);
  for (const t of all) t.release();
});

test('TestAdmissionSamePriorityFirstQueuedOrder', T, async () => {
  const q = new VerifyQueue(1, 100, { load: () => 0 });
  const base = Date.UTC(2026, 10, 8, 10, 0, 0);
  const holder = q.enter({ wi: 'wi_holder', since: new Date(base - 3600_000) });
  const a = q.enter({ wi: 'wi_a', since: new Date(base) });
  const b = q.enter({ wi: 'wi_b', since: new Date(base + 300_000) });
  const b2 = q.enter({ wi: 'wi_b2', since: new Date(base + 300_000) });
  const re = q.enter({ wi: 'wi_re', since: new Date(base - 300_000) });
  const order = [re, a, b, b2];
  assert.deepEqual(order.map((t) => t.state()[0]), [1, 2, 3, 4]);
  holder.release();
  for (let i = 0; i < order.length; i++) {
    const rest = [];
    for (const t of order.slice(i)) rest.push(await admitted(t));
    assert.equal(rest.indexOf(true), 0, `admission ${i}`);
    assert.equal(rest.lastIndexOf(true), 0, `admission ${i}`);
    order[i]!.release();
  }
});

test('the load reason prints as Go %.2f / %g (ties to even, exponent form)', T, () => {
  const q = new VerifyQueue(4, 2, { load: () => 2.125 });
  q.enter({ wi: 'wi_run' });
  assert.equal(q.enter({ wi: 'wi_q' }).state()[1], 'load 2.12 at or above the threshold 2');
  const big = new VerifyQueue(4, 1e6, { load: () => 2e6 });
  big.enter({ wi: 'wi_run' });
  assert.equal(big.enter({ wi: 'wi_q' }).state()[1], 'load 2000000.00 at or above the threshold 1e+06');
});

test('readLoadAvg answers /proc/loadavg\'s two-decimal figure', T, () => {
  const v = readLoadAvg();
  if (process.platform !== 'linux') {
    assert.equal(v, null);
    return;
  }
  assert.notEqual(v, null);
  assert.equal(Number(v!.toFixed(2)), v);
  assert.ok(Math.abs(v! - loadavg()[0]!) < 0.011);
  const proc = Number(readFileSync('/proc/loadavg', 'utf8').split(' ')[0]);
  assert.ok(Math.abs(v! - proc) < 1, `${v} vs ${proc}`);
});
