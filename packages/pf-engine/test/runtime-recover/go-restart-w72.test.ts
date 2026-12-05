// go-restart-w72.test.ts — Go runtime tests of the W72 refused-close / retry-chain acceptance (polyforge#286 dev.29
// D1e; Go: internal/polyforge/runtime/w72_refused_close_settles_once_test.go, w72_verify_refused_livelock_repro_test.go):
// a REAL station restart over a seeded record; a typed 4xx refusal runs its aftermath once and parks, an unreachable
// hub backs off and terminates at its window. Every assertion counts hub calls and runtime events (the event tap);
// the capsule's git is the scene fake (Go: initGitCapsule), the crashed tree the reap seam (Go: a sleeper).

import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { ERROR_CODES, type api, type protocol } from '@polyforge/pf-core/contract';
import { PfError, asPfError } from '@polyforge/pf-core/errors';
import {
  EventCloseRefused, EventRetryExhausted, FinishBlocked, FinishPaused, FinishWrapped, RTFinished, fill, sessionPathFor, stop,
} from '@polyforge/pf-engine/runtime/core';
import { EventSessionVerifyOutage, restart } from '@polyforge/pf-engine/runtime/recover';
import {
  StateEndPending, StatePaused, StateSealing, jobInfo, jobOf, loadState, type Config, type jobRecord,
} from '@polyforge/pf-engine/runtime/state';
import { FakeHub, newTestRuntime, recordOf, settleOps, sleep, waitFor, writeStateFile, type Rig } from './helpers.ts';

const hour = 60 * 60_000;

/** w72RecordingHub (w72_verify_refused_livelock_repro_test.go:45): stamps every SessionVerify and SessionEnd. */
class W72RecordingHub extends FakeHub {
  verifyAt: number[] = [];
  endAt: number[] = [];
  /** runs at each SessionEnd before the hub answers (the retry schedule's sampling point) */
  onEnd: (() => void) | null = null;
  override async sessionVerify(wi: string, sessionID: string): Promise<api.SessionVerifyResponse> {
    this.verifyAt.push(Date.now());
    return super.sessionVerify(wi, sessionID);
  }
  override async sessionEnd(wi: string, req: api.SessionEndRequest): Promise<void> {
    this.endAt.push(Date.now());
    this.onEnd?.();
    return super.sessionEnd(wi, req);
  }
  endTimes(): number[] {
    return [...this.endAt];
  }
  verifyTimes(): number[] {
    return [...this.verifyAt];
  }
}

/** w72Gaps: the spacing between consecutive stamps (ms). */
function w72Gaps(at: number[]): number[] {
  const gaps: number[] = [];
  for (let i = 1; i < at.length; i++) gaps.push(at[i]! - at[i - 1]!);
  return gaps;
}

/** w72ScheduledWait: EndRetryBase doubled per retry, capped at EndRetryMax. */
function w72ScheduledWait(base: number, ceil: number, retries: number): number {
  if (retries < 1) return 0;
  let wait = base;
  for (let i = 1; i < retries; i++) wait = Math.min(2 * wait, ceil);
  return wait;
}

/** w72BackoffGrows: the spacing grew at least 3× from the first gap to the last (fewer than three rounds: grew). */
function w72BackoffGrows(at: number[]): boolean {
  const gaps = w72Gaps(at);
  if (gaps.length < 2) return true;
  return gaps[gaps.length - 1]! >= 3 * gaps[0]!;
}

const w72WindowFactor = 32;
const w72RetryBound = 7;

/** w72EventCounter: the runtime events through the event tap. */
class W72EventCounter {
  counts = new Map<string, number>();
  lastAt = new Map<string, number>();
  readonly tap = (_wi: string, kind: string): void => {
    this.counts.set(kind, (this.counts.get(kind) ?? 0) + 1);
    this.lastAt.set(kind, Date.now());
  };
  get(kind: string): number {
    return this.counts.get(kind) ?? 0;
  }
  at(kind: string): number {
    return this.lastAt.get(kind) ?? 0;
  }
}

/** w72BlockedFinishes: drains toOB and counts the RTFinished(blocked) messages. */
function w72BlockedFinishes(rig: Rig): number {
  return rig.toOB.drain().filter((m: protocol.RTMsg) => m.kind === RTFinished && m.reason === FinishBlocked).length;
}

async function w72Rig(cfg: Partial<Config>): Promise<{ rig: Rig; hub: W72RecordingHub; events: W72EventCounter }> {
  const hub = new W72RecordingHub();
  const events = new W72EventCounter();
  const rig = await newTestRuntime({ ...cfg, eventTap: events.tap }, hub);
  return { rig, hub, events };
}

async function seedRecord(rig: Rig, wi: string, init: Partial<jobRecord> = {}): Promise<jobRecord> {
  const rec0 = recordOf(rig, wi, init);
  const rec = { ...rec0, transcript: sessionPathFor(rec0.capsule_dir, rec0.session_fingerprint), ...init };
  await mkdir(rec.capsule_dir, { recursive: true }); // Go: initGitCapsule
  await writeStateFile(rig, [rec]);
  return rec;
}

async function restartSettled(rig: Rig): Promise<void> {
  await restart(rig.r, new AbortController().signal);
  await settleOps(rig.r, 20_000);
}

async function records(rig: Rig): Promise<jobRecord[]> {
  return ((await loadState(rig.r.statePath)).jobs ?? []).filter((x): x is jobRecord => x !== null);
}

const revoked = (): PfError => new PfError(ERROR_CODES.ErrCoreForbidden, 'machine key revoked');

// w72_refused_close_settles_once_test.go

test('TestW72RefusedCloseAftermathRunsOnce', { timeout: 30_000 }, async () => {
  const base = 50;
  const window = 32 * base;
  const { rig, hub, events } = await w72Rig({ endRetryBaseMs: base, endRetryMaxMs: hour });
  try {
    const wi = 'wi_w72_once';
    // the machine key was revoked: verify AND every close are refused
    hub.lookupErr.set(wi, revoked());
    await seedRecord(rig, wi);
    await restartSettled(rig);
    assert.ok(rig.scene.reaps.some((x) => x.wi === wi));
    await sleep(window);
    const outages = events.get(EventSessionVerifyOutage);
    const refused = events.get(EventCloseRefused);
    const exhausted = events.get(EventRetryExhausted);
    const ends = hub.endTimes();
    const finished = w72BlockedFinishes(rig);
    const state = jobInfo(rig.r, wi);
    assert.deepEqual([outages, refused], [1, 1], `a refused verify/close must run its aftermath exactly once (SessionEnd attempts=${ends.length})`);
    assert.deepEqual([finished, ends.length], [1, 1], 'the blocked verdict must be delivered once');
    assert.equal(exhausted, 0, 'a refusal is final, not an exhausted retry chain');
    assert.equal(state?.state, StateEndPending, `the refused record must stay visible as ${StateEndPending}`);
    // a second window: nothing is retried behind the parked record
    await sleep(window);
    assert.equal(hub.endTimes().length, ends.length, 'the parked record was retried');
    assert.equal(w72BlockedFinishes(rig), 0, 'further blocked verdicts after the record parked');
    assert.equal(events.get(EventSessionVerifyOutage), outages, 'further session_verify_outage events after the record parked');
  } finally {
    await rig.cleanup();
  }
});

test('TestW72RefusedVerifyOnClosingRecordIsNotReblocked', { timeout: 30_000 }, async () => {
  const base = 50;
  const { rig, hub, events } = await w72Rig({ endRetryBaseMs: base, endRetryMaxMs: hour });
  try {
    const wi = 'wi_w72_parked';
    hub.lookupErr.set(wi, revoked());
    // the crashed station's blocked close: END_PENDING, the hub never heard it
    await seedRecord(rig, wi, { state: StateEndPending, end_note: 'workflow blocked: the owner holds the next move (resume / cancel)' });
    await restartSettled(rig);
    assert.ok(rig.scene.reaps.some((x) => x.wi === wi));
    await sleep(4 * base);
    assert.equal(hub.endTimes().length, 0, 'an already-closing record must not re-run its close');
    assert.equal(w72BlockedFinishes(rig), 0, 'an already-closing record must not re-emit its verdict');
    assert.equal(events.get(EventSessionVerifyOutage), 1, 'the refused verify on a closing record must be named once');
    const recs = await records(rig);
    assert.equal(recs.length, 1);
    assert.equal(recs[0]?.state, StateEndPending, 'the parked record must stay end_pending');
  } finally {
    await rig.cleanup();
  }
});

test('TestW72RefusedSealCloseIsParked', { timeout: 30_000 }, async () => {
  const base = 50;
  const window = 8 * base;
  const { rig, hub, events } = await w72Rig({ endRetryBaseMs: base, endRetryMaxMs: hour });
  try {
    const wi = 'wi_w72_seal_refused';
    const rec = await seedRecord(rig, wi, { state: StateSealing, stop_reason: FinishWrapped });
    hub.hold(wi, rec.session_id, 'running'); // the verify MATCHES
    hub.end.set(wi, new PfError(ERROR_CODES.ErrCoreForbidden, 'work item wi_w72_seal_refused was deleted'));
    await restartSettled(rig);
    await sleep(window);
    assert.equal(hub.endTimes().length, 1, 'a refused close must be attempted exactly once');
    assert.equal(events.get(EventCloseRefused), 1, 'the refused close must leave its one close_refused event');
    assert.equal(events.get(EventRetryExhausted), 0, 'a refusal is final, not an exhausted chain');
    assert.equal(jobInfo(rig.r, wi)?.state, StateSealing, `the parked close must stay visible as ${StateSealing}`);
  } finally {
    await rig.cleanup();
  }
});

test('TestW72RetryChainIsBounded', { timeout: 30_000 }, async () => {
  const base = 50;
  const ceil = 4 * base; // three doublings reach it: 50, 100, 200
  const window = 10 * ceil;
  const { rig, hub, events } = await w72Rig({ endRetryBaseMs: base, endRetryMaxMs: ceil, endRetryWindowMs: window });
  try {
    const wi = 'wi_w72_bounded';
    // the backoff the product schedules: j.retryInMs at a SessionEnd is the wait that led to it
    const waits: number[] = [];
    hub.onEnd = () => {
      const j = jobOf(rig.r, wi);
      if (j !== null) waits.push(j.retryInMs);
    };
    const rec = await seedRecord(rig, wi, { state: StateSealing, stop_reason: FinishWrapped });
    hub.hold(wi, rec.session_id, 'running'); // the verify MATCHES
    hub.end.set(wi, new Error('connection refused')); // only the close is unreachable
    await restartSettled(rig);

    // while the chain lives, the close door says it is being retried
    const live = await stop(rig.r, null, wi, FinishWrapped).then(() => null, (err: unknown) => err as Error);
    assert.ok(live !== null && live.message.includes('retried with backoff') && !live.message.includes('exhausted'),
      `a close during a live retry chain must answer the in-progress conflict naming the retry, got ${String(live)}`);

    await waitFor(() => events.get(EventRetryExhausted) > 0, 10_000, 'the retry chain to hit its bound');
    await waitFor(() => rig.r.boxes.size === 0, 5_000, 'the actors to finish');
    const ends = hub.endTimes();
    const gaps = w72Gaps(ends);
    assert.ok(waits.length >= 3 && waits.length === ends.length,
      `too few retries to show the backoff: ${ends.length} SessionEnd attempts, sampled waits ${waits.join(',')}`);
    for (let i = 1; i < waits.length; i++) {
      assert.equal(waits[i], w72ScheduledWait(base, ceil, i),
        `the retry schedule did not back off: retry ${i} (scheduled waits ${waits.join(',')})`);
    }
    for (let i = 1; i < waits.length && i - 1 < gaps.length; i++) {
      assert.ok(gaps[i - 1]! >= waits[i]!,
        `the observed retry came early: gap ${i - 1} is ${gaps[i - 1]}ms, shorter than the ${waits[i]}ms scheduled (gaps ${gaps.join(',')})`);
    }
    // the bound is the window, measured from the product's own chain start (retrySince)
    const j = jobOf(rig.r, wi);
    assert.notEqual(j, null, 'the record vanished before its bound could be checked');
    const since = j!.retrySince?.getTime() ?? 0;
    const exhaustedAt = events.at(EventRetryExhausted);
    assert.ok(since !== 0 && exhaustedAt !== 0, 'the chain\'s start and exhaustion were observed');
    assert.ok(exhaustedAt - since >= window, `the chain gave up after ${exhaustedAt - since}ms, before its ${window}ms window`);
    assert.equal(events.get(EventRetryExhausted), 1, 'the bound must be named once by a retry_exhausted event');
    await sleep(2 * ceil); // a bound that leaks would keep calling
    assert.equal(hub.endTimes().length, ends.length, 'the chain kept retrying past its bound');
    assert.equal(jobInfo(rig.r, wi)?.state, StateSealing, `the record must stay visible as ${StateSealing}`);

    // exhausted: the close door must not promise a retry that never comes
    const err = await stop(rig.r, null, wi, FinishWrapped).then(() => null, (e: unknown) => e);
    const ae = asPfError(err);
    assert.equal(ae?.code, ERROR_CODES.ErrDaemonConflict, `a close of the exhausted record must answer the in-progress conflict, got ${String(err)}`);
    assert.ok(ae!.detail.includes('retry chain is exhausted') && ae!.detail.includes('restart the daemon') && !ae!.detail.includes('retried with backoff'),
      `the exhausted chain's conflict must say nothing retries it and how to recover, got ${ae!.detail}`);
  } finally {
    await rig.cleanup();
  }
});

test('TestRetryWindowDefaultOutlastsAnHourOfOutage', { timeout: 5_000 }, () => {
  const c: Config = {};
  fill(c);
  assert.ok((c.endRetryWindowMs ?? 0) >= hour, `the default retry window ${c.endRetryWindowMs}ms gives up inside an hour-long aihub outage`);
  assert.ok((c.endRetryWindowMs ?? 0) >= 10 * (c.endRetryMaxMs ?? 0), 'the default retry window holds fewer than ten attempts at the ceiling');
});

test('TestW72RefusedPendingCloseReplayIsNotRetried', { timeout: 30_000 }, async () => {
  const base = 50;
  const window = 8 * base;
  const { rig, hub, events } = await w72Rig({ endRetryBaseMs: base, endRetryMaxMs: hour });
  try {
    const wi = 'wi_w72_pending_close_refused';
    // a terminal close persisted, its SessionEnd lost
    const rec = await seedRecord(rig, wi, { state: StatePaused, clean_pause: true, stop_reason: FinishWrapped });
    hub.hold(wi, rec.session_id, 'running'); // the verify MATCHES
    hub.end.set(wi, new PfError(ERROR_CODES.ErrCoreForbidden, 'work item ' + wi + ' was deleted'));
    await restartSettled(rig);
    await sleep(window);
    assert.equal(hub.endTimes().length, 1, 'a refused pending-close replay must be attempted exactly once');
    assert.equal(events.get(EventCloseRefused), 1, 'the refused replay must leave its one close_refused event');
    assert.equal(events.get(EventRetryExhausted), 0, 'a refusal is final, not an exhausted retry chain');
    const recs = await records(rig);
    assert.equal(recs.length, 1);
    assert.ok(recs[0]?.state === StatePaused && recs[0].stop_reason === FinishWrapped,
      `the parked record must stay paused with its pending wrapped verdict, got ${JSON.stringify(recs[0])}`);
    await sleep(window); // a second window: nothing re-runs the replay behind the parked record
    assert.equal(hub.endTimes().length, 1, 'the parked replay was retried');
  } finally {
    await rig.cleanup();
  }
});

test('TestW72RefusedPendingPauseReplayIsNotRetried', { timeout: 30_000 }, async () => {
  const base = 50;
  const window = 8 * base;
  const { rig, hub, events } = await w72Rig({ endRetryBaseMs: base, endRetryMaxMs: hour });
  try {
    const wi = 'wi_w72_pending_pause_refused';
    // the pause persisted, its SessionEnd never landed
    const rec = await seedRecord(rig, wi, { state: StatePaused, clean_pause: true, stop_reason: FinishPaused });
    hub.hold(wi, rec.session_id, 'running'); // the hub still shows running
    hub.end.set(wi, revoked());
    await restartSettled(rig);
    await sleep(window);
    assert.equal(hub.endTimes().length, 1, 'a refused pending-pause replay must be attempted exactly once');
    assert.equal(events.get(EventCloseRefused), 1, 'the refused pause replay must leave its one close_refused event');
    assert.equal(events.get(EventRetryExhausted), 0, 'a refusal is final, not an exhausted retry chain');
    const recs = await records(rig);
    assert.equal(recs.length, 1);
    assert.ok(recs[0]?.state === StatePaused && recs[0].stop_reason === FinishPaused,
      `the parked record must stay paused with its pause intent, got ${JSON.stringify(recs[0])}`);
    await sleep(window);
    assert.equal(hub.endTimes().length, 1, 'the parked pause replay was retried');
  } finally {
    await rig.cleanup();
  }
});

// w72_verify_refused_livelock_repro_test.go

test('TestW72RefusedVerifyCloseIsNotRerunEveryBase', { timeout: 30_000 }, async () => {
  const base = 100;
  const window = w72WindowFactor * base;
  const { rig, hub, events } = await w72Rig({ endRetryBaseMs: base, endRetryMaxMs: hour });
  try {
    const wi = 'wi_w72_refused_verify';
    // the machine key was revoked: verify (and every close sent under that session) is refused with a typed 4xx
    hub.lookupErr.set(wi, revoked());
    await seedRecord(rig, wi);
    await restartSettled(rig);
    await sleep(window);
    const outages = events.get(EventSessionVerifyOutage);
    const ends = hub.endTimes();
    assert.ok(outages > 0, 'no session_verify_outage event: the refused-verify path never ran, so this repro is vacuous');
    assert.ok(!(outages > w72RetryBound && !w72BackoffGrows(ends)),
      `REPORTED FAILURE: a verify the hub refuses with a 4xx re-ran the whole blocked/end_pending failure aftermath ${outages} times in ${window}ms (gaps ${w72Gaps(ends).join(',')})`);
  } finally {
    await rig.cleanup();
  }
});

test('TestW72SelfScheduledSealCloseRetryKeepsItsBackoff', { timeout: 30_000 }, async () => {
  const base = 100;
  const window = w72WindowFactor * base;
  const { rig, hub } = await w72Rig({ endRetryBaseMs: base, endRetryMaxMs: hour });
  try {
    const wi = 'wi_w72_seal_backoff';
    // the crashed station's close: SEALING with its verdict already recorded
    const rec = await seedRecord(rig, wi, { state: StateSealing, stop_reason: FinishWrapped });
    hub.hold(wi, rec.session_id, 'running'); // the verify MATCHES
    hub.end.set(wi, new Error('connection refused')); // only the SessionEnd fails
    await restartSettled(rig);
    await sleep(window);
    const ends = hub.endTimes();
    assert.ok(ends.length > 0, 'no SessionEnd attempt: the recorded close was never retried, so this repro is vacuous');
    assert.ok(!(ends.length > w72RetryBound && !w72BackoffGrows(ends)),
      `REPORTED FAILURE (sealing entry): a SEALING close re-run ${ends.length} times in ${window}ms (gaps ${w72Gaps(ends).join(',')})`);
  } finally {
    await rig.cleanup();
  }
});
