// cadence.test.ts — the supervisor's rhythms on an injected clock (polyforge#286 dev.29 D3d): the tick-driven
// monitor (Go's newTickDrivenMonitor shape) with a fake commitPush and a fake session verifier, one tick per poll
// interval, both the judging clock (Link.now) and the wall clock (cfg.now) on one FakeClock. Pinned against
// Go monitor.go / session.go: the push retry ladder (10s doubling to the 5m cap, one push_backpressure per episode,
// a success ends it), a newer Version pushed at once, the judging moment of rule 0 and of the driver stall, and
// the M4 revalidation cadence (every interval, a transport failure retried after min(30s, interval), a refused
// credential re-checked at the next tick, a mismatch superseding once).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { api } from '@polyforge/pf-core/contract';
import { EvPublished, EvPushBackpressure, EvPushFailed, EvSessionSuperseded, EvSessionVerifyFailed } from '../../src/observe/events.ts';
import { OBSuperseded, RTStarted, type Monitor } from '../../src/observe/monitor.ts';
import { sessionFingerprint } from '../../src/observe/session.ts';
import { FakeClock, HOUR, MIN, SEC, T, bodyOf, eventsOf, newTickDrivenMonitor, noVerdict, pushed, writeExec, FakeHandle } from './fake.ts';

const T0 = Date.UTC(2026, 11, 4, 3, 0, 0);

/** One tick, then the push and verify tasks it started settle through the monitor (the loop's cases, in order). */
async function tick(m: Monitor, clk: FakeClock, ms: number): Promise<void> {
  clk.advance(ms);
  await m.onTick();
  const p = m.pushTask;
  if (p !== null) await m.onPushResult(await p);
  const v = m.verifyTask;
  if (v !== null) await m.onVerifyResult(await v);
}

/** A scripted PushFunc recording each attempt's wall-clock second (relative to T0). */
function recorder(clk: FakeClock, fail: () => Error | null) {
  const at: number[] = [];
  const push = async () => {
    at.push((clk.now().getTime() - T0) / SEC);
    const err = fail();
    return err === null ? pushed('sha_ok') : pushed('sha_local', false, err);
  };
  return { at, push };
}

test('push retry ladder: 10s doubling to the 5m cap, backpressure once, a success ends the episode', T, async (t) => {
  const clk = new FakeClock(T0);
  let failing = true;
  const rec = recorder(clk, () => (failing ? new Error('GIT-500: upstream refused') : null));
  const { m } = await newTickDrivenMonitor(t, clk, SEC, (c) => {
    c.pushRetryBackoffMs = 10 * SEC;
    c.pushBackoffMaxMs = 5 * MIN;
    c.push = rec.push as typeof c.push;
  });
  writeExec(m, 1, 'code');
  await m.drainFacts(); // the event-triggered push at t=0
  await m.onPushResult(await m.pushTask!);
  for (let s = 1; s <= 910; s++) await tick(m, clk, SEC);
  // delays 10, 20, 40, 80, 160, then the 300s cap
  assert.deepEqual(rec.at, [0, 10, 30, 70, 150, 310, 610, 910]);
  assert.equal((await eventsOf(m, EvPushFailed)).length, 8);
  const bp = await eventsOf(m, EvPushBackpressure);
  assert.equal(bp.length, 1, 'one push_backpressure per episode');
  assert.equal(bodyOf(bp[0]!).failed_pushes, 6, 'raised when the delay reached its cap (the sixth failure)');
  noVerdict(m, 'the agent is never killed by a push degradation');

  failing = false;
  for (let s = 1; s <= 300; s++) await tick(m, clk, SEC);
  assert.equal(rec.at.at(-1), 1210, 'the retry at the cap delay succeeds');
  const pub = await eventsOf(m, EvPublished);
  assert.equal(pub.length, 1);
  assert.deepEqual(bodyOf(pub[0]!), { commit_ms: 0, local_commit: 'sha_ok', push_ms: 0, pushed: true, version: 1 });
  assert.equal(m.backoffMs, 0, 'a success resets the ladder');
  assert.equal(m.backpressured, false);
});

test('a newer Version is pushed at once despite the delay, without restarting the ladder', T, async (t) => {
  const clk = new FakeClock(T0);
  const rec = recorder(clk, () => new Error('GIT-500: upstream refused'));
  const { m } = await newTickDrivenMonitor(t, clk, SEC, (c) => {
    c.pushRetryBackoffMs = HOUR;
    c.pushBackoffMaxMs = 4 * HOUR; // reached at the third failure
    c.push = rec.push as typeof c.push;
  });
  for (let v = 1; v <= 4; v++) {
    writeExec(m, v, 'code');
    await tick(m, clk, SEC);
  }
  assert.deepEqual(rec.at, [1, 2, 3, 4], 'each new Version at once');
  assert.equal((await eventsOf(m, EvPushBackpressure)).length, 1);
  for (let s = 0; s < 120; s++) await tick(m, clk, SEC);
  assert.equal(rec.at.length, 4, 'the failed Version waits out its delay');
});

test('a push that reports success without pushing is retried, never published', T, async (t) => {
  const clk = new FakeClock(T0);
  const { m } = await newTickDrivenMonitor(t, clk, SEC, (c) => {
    c.push = (async () => pushed('sha_x', false)) as typeof c.push;
  });
  writeExec(m, 1, 'code');
  await tick(m, clk, SEC);
  assert.equal((await eventsOf(m, EvPublished)).length, 0);
  const f = await eventsOf(m, EvPushFailed);
  assert.equal(f.length, 1);
  assert.equal(bodyOf(f[0]!).error, 'push reported success without pushing (sha="sha_x")');
});

test('judging cadence: rule 0 fires at the first tick past X, the driver stall at N', T, async (t) => {
  const clk = new FakeClock(T0);
  const { m, ob } = await newTickDrivenMonitor(t, clk, SEC, (c) => {
    c.driverStallMs = 10 * MIN;
  });
  m.link.fact({ kind: 'step_started', step: 'fix', spawnN: 1, model: 'm', harness: 'pi', startedAt: clk.now(), thresholds: { silenceMs: 60 * SEC } });
  let firedAt = -1;
  for (let s = 1; s <= 70 && firedAt < 0; s++) {
    await tick(m, clk, SEC);
    const vs = m.link.verdicts.drain();
    if (vs.length > 0) {
      assert.equal(vs.length, 1);
      assert.equal(vs[0]!.kind, 'step_dead');
      firedAt = s;
    }
  }
  assert.ok(firedAt === 60 || firedAt === 61, `harness_silent at ${firedAt}s, want the tick reaching X=60s`);

  m.link.fact({ kind: 'step_ended', step: 'fix', spawnN: 1, outcome: 'exited_without_result', exitCode: 1 });
  await tick(m, clk, SEC); // between steps from here
  let stalledAt = -1;
  for (let s = 1; s <= 11 * 60 && stalledAt < 0; s++) {
    await tick(m, clk, SEC);
    if (m.link.verdicts.drain().some((v) => v.kind === 'driver_stalled')) stalledAt = s;
  }
  assert.equal(stalledAt, 600, 'driver_stalled exactly when the gap reaches N');
  const msg = ob.pop();
  assert.equal(msg?.reason, 'driver_stalled');
  assert.equal(msg?.detail, 'driver stalled between steps for 10m0s');
  for (let s = 0; s < 60; s++) await tick(m, clk, SEC);
  assert.equal(ob.pop(), undefined, 'one escalation per gap (quiet until RTRecovered)');
});

class FakeVerifier {
  calls: number[] = [];
  answer: () => api.SessionVerifyResponse | Error = () => ({ work_item_id: 'wi_test', matches: true, status: 'running', clean_pause: false });
  readonly clk: FakeClock;
  constructor(clk: FakeClock) {
    this.clk = clk;
  }
  sessionVerify = async (_wi: string, _sid: string): Promise<api.SessionVerifyResponse> => {
    this.calls.push((this.clk.now().getTime() - T0) / SEC);
    const a = this.answer();
    if (a instanceof Error) throw a;
    return a;
  };
}

async function sessionMonitor(t: Parameters<typeof newTickDrivenMonitor>[0], clk: FakeClock, v: FakeVerifier, everyMs: number, mod?: Parameters<typeof newTickDrivenMonitor>[3]) {
  const tm = await newTickDrivenMonitor(t, clk, SEC, (c) => {
    c.verify = v;
    c.revalidateMs = everyMs;
    mod?.(c);
  });
  tm.m.attach({ msg: { kind: RTStarted, work_item: 'wi_test', spawn_n: 1, session_id: 'sess-secret' }, handle: new FakeHandle() });
  return tm;
}

test('revalidation cadence: every interval; a transport failure retries after min(30s, interval), log only', T, async (t) => {
  const clk = new FakeClock(T0);
  const v = new FakeVerifier(clk);
  const { m, ob } = await sessionMonitor(t, clk, v, 60 * SEC);
  for (let s = 1; s <= 121; s++) await tick(m, clk, SEC);
  assert.deepEqual(v.calls, [1, 61, 121]);
  v.answer = () => new Error('dial tcp: connection refused');
  for (let s = 1; s <= 60; s++) await tick(m, clk, SEC);
  assert.deepEqual(v.calls, [1, 61, 121, 181], 'the failed check at 181');
  v.answer = () => ({ work_item_id: 'wi_test', matches: true, status: 'running', clean_pause: false });
  for (let s = 1; s <= 30; s++) await tick(m, clk, SEC);
  assert.deepEqual(v.calls, [1, 61, 121, 181, 211], 'retried 30s after the transport failure, not 60s');
  const failed = await eventsOf(m, EvSessionVerifyFailed);
  assert.equal(failed.length, 1);
  assert.equal(bodyOf(failed[0]!).error, 'dial tcp: connection refused');
  assert.ok(!JSON.stringify(failed).includes('sess-secret'), 'the session secret never reaches an event');
  assert.equal(ob.pop(), undefined, 'a transport error is never acted on');
});

test('a refused push credential re-checks the session at the next tick', T, async (t) => {
  const clk = new FakeClock(T0);
  const v = new FakeVerifier(clk);
  const { m } = await sessionMonitor(t, clk, v, 30 * SEC, (c) => {
    c.push = (async () => pushed('', false, new Error("fatal: Authentication failed for 'http://hub/x.git'"))) as typeof c.push;
  });
  await tick(m, clk, SEC); // first check at 1
  await tick(m, clk, SEC);
  writeExec(m, 1, 'code');
  await tick(m, clk, SEC); // the refused push at 3 (its result settles after the tick's own check)
  await tick(m, clk, SEC);
  assert.deepEqual(v.calls.slice(0, 2), [1, 4], 're-checked at the next tick, not 30s after the last check');
});

test('a mismatch supersedes once: the event, OBSuperseded with the old fingerprint, the monitor stops', T, async (t) => {
  const clk = new FakeClock(T0);
  const v = new FakeVerifier(clk);
  v.answer = () => ({ work_item_id: 'wi_test', matches: false, status: 'running', current_fingerprint: 'feedfacecafebeef', clean_pause: false });
  const { m, ob } = await sessionMonitor(t, clk, v, 30 * SEC);
  await tick(m, clk, SEC);
  const ev = await eventsOf(m, EvSessionSuperseded);
  assert.equal(ev.length, 1);
  assert.equal(bodyOf(ev[0]!).current_fingerprint, 'feedfacecafebeef');
  const msg = ob.pop();
  assert.equal(msg?.kind, OBSuperseded);
  assert.equal(msg?.session_fp, sessionFingerprint('sess-secret'));
  assert.equal(msg?.session_fp?.length, 16);
  assert.ok(m.stopping, 'the monitor stops');
  assert.equal(ob.pop(), undefined);
});
