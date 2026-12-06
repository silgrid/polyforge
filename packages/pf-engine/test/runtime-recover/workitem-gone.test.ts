// workitem-gone.test.ts (polyforge#305 B2): the AIHub's typed missing-work-item answer (CORE-404 — the work item is
// not there, or this Cell's key can no longer read it) to a held record releases it locally as dev.31 ROTDRAIN's forced
// rotation does — killed, capsule quarantined, record dropped, one work_item_gone event, nothing sent to the AIHub,
// nothing retried — whether or not a forced rotation is being checked. Before, without the station's mark a CORE-404
// parked the record end_pending for good: it held a concurrency slot, `pf cancel` answered 409, every restart parked it
// again, and the 30 s revalidation of paused records ignored the 404. The revalidation tick now also covers the idle
// end_pending and sealing records a live close parked on a refusal; any answer but CORE-404 still changes nothing.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PfError } from '@polyforge/pf-core/errors';
import { EventCloseRefused, FinishWrapped, stop } from '@polyforge/pf-engine/runtime/core';
import { EventSessionVerifyOutage, EventWorkItemGone, restart } from '@polyforge/pf-engine/runtime/recover';
import {
  StateEndPending, StatePaused, StateRunning, StateSealing, jobOf, loadState, type JobState, type jobRecord,
} from '@polyforge/pf-engine/runtime/state';
import { mkdir } from 'node:fs/promises';
import {
  newTestRuntime, recordOf, seedJob, settleOps, sleep, testCapsuleDir, writeStateFile, type Rig,
} from './helpers.ts';

const T = { timeout: 30_000 };
const gone = (wi: string): PfError => new PfError('CORE-404', `work item ${wi}`);

async function persisted(rig: Rig): Promise<string[]> {
  return ((await loadState(rig.r.statePath)).jobs ?? []).filter((x): x is jobRecord => x !== null).map((x) => x.work_item_id);
}

function assertReleased(rig: Rig, wi: string): void {
  assert.equal(jobOf(rig.r, wi), null, `${wi} is still held`);
  assert.ok(rig.scene.quarantined.includes(testCapsuleDir(rig, wi)), `${wi}'s capsule was not quarantined`);
  const ev = rig.events.filter((e) => e.wi === wi && e.kind === EventWorkItemGone);
  assert.equal(ev.length, 1, `${wi}: one work_item_gone event`);
  assert.match(String(ev[0]?.body['detail'] ?? ''), new RegExp(`has no work item ${wi}`));
  assert.doesNotMatch(String(ev[0]?.body['detail'] ?? ''), /key rotation/, 'no rotation was forced: the detail must not claim one');
}

const restartCases: Array<[string, JobState]> = [
  ['wi_g_running', StateRunning],
  ['wi_g_paused', StatePaused],
  ['wi_g_endpending', StateEndPending],
  ['wi_g_sealing', StateSealing],
];

test('TestPF305RestartReleasesGoneWithoutTheMark: an ordinary start meeting CORE-404 releases every record (no W72 park, nothing sent, nothing retried)', T, async () => {
  const rig = await newTestRuntime();
  try {
    const recs: jobRecord[] = [];
    for (const [wi, st] of restartCases) {
      const rec = recordOf(rig, wi, { state: st, ...(st === StateSealing && { stop_reason: 'wrapped' }) });
      await mkdir(rec.capsule_dir, { recursive: true });
      recs.push(rec);
      rig.hub.lookupErr.set(wi, gone(wi));
    }
    await writeStateFile(rig, recs);
    await restart(rig.r, new AbortController().signal);
    await settleOps(rig.r, 20_000);
    for (const [wi] of restartCases) assertReleased(rig, wi);
    assert.equal(rig.events.filter((e) => e.kind === EventSessionVerifyOutage || e.kind === EventCloseRefused).length, 0, 'a CORE-404 must release, not park');
    assert.deepEqual(rig.hub.endWIs, [], 'nothing may reach the AIHub');
    assert.deepEqual(await persisted(rig), [], 'the released records must leave runtime-state.json');
    const calls = rig.hub.log.length;
    await sleep(300);
    assert.equal(rig.hub.log.length, calls, 'something retried behind the released records');
  } finally {
    await rig.cleanup();
  }
});

/** One idle held record of wi in state st, its session held at the hub. */
async function held(rig: Rig, wi: string, st: JobState): Promise<void> {
  const j = await seedJob(rig, wi);
  j.state = st;
  if (st === StateSealing) j.stopReason = FinishWrapped;
  rig.hub.hold(wi, j.sessionID, st === StatePaused ? 'paused' : 'running');
}

test('TestPF305RevalidationReleasesGoneParkedRecords: the periodic check releases a paused, end_pending or sealing record the AIHub answers CORE-404', T, async () => {
  const rig = await newTestRuntime();
  try {
    const cases: Array<[string, JobState]> = [
      ['wi_v_paused', StatePaused],
      ['wi_v_endpending', StateEndPending], // a live blocked close parked on a refusal
      ['wi_v_sealing', StateSealing], // a live terminal close parked on a refusal
    ];
    for (const [wi, st] of cases) {
      await held(rig, wi, st);
      rig.hub.lookupErr.set(wi, gone(wi));
    }
    rig.r.lc.revalidatePaused();
    await settleOps(rig.r, 20_000);
    for (const [wi] of cases) assertReleased(rig, wi);
    assert.deepEqual(rig.hub.endWIs, [], 'nothing may reach the AIHub');
    assert.deepEqual(await persisted(rig), []);
    // the operator's cancel of a released record no longer meets the end_pending 409: the record is simply gone
    await assert.rejects(stop(rig.r, null, 'wi_v_endpending', 'canceled'), (err: Error) => {
      assert.notEqual((err as PfError).code, 'DAEMON-409', `cancel still answers 409: ${err.message}`);
      return true;
    });
  } finally {
    await rig.cleanup();
  }
});

test('TestPF305RevalidationLeavesOtherAnswers: a match, an outage or another refusal changes nothing; a running record is not checked', T, async () => {
  const rig = await newTestRuntime();
  try {
    await held(rig, 'wi_o_match', StateEndPending);
    await held(rig, 'wi_o_outage', StatePaused);
    rig.hub.lookupErr.set('wi_o_outage', new Error('connect ECONNREFUSED 127.0.0.1:8420'));
    await held(rig, 'wi_o_forbidden', StateEndPending);
    rig.hub.lookupErr.set('wi_o_forbidden', new PfError('CORE-403', 'PROJECT_DEACTIVATED'));
    await held(rig, 'wi_o_sealing503', StateSealing);
    rig.hub.lookupErr.set('wi_o_sealing503', new PfError('CORE-503', 'unavailable'));
    await held(rig, 'wi_o_running', StateRunning);
    rig.hub.lookupErr.set('wi_o_running', gone('wi_o_running'));
    rig.r.lc.revalidatePaused();
    await settleOps(rig.r, 20_000);
    for (const wi of ['wi_o_match', 'wi_o_outage', 'wi_o_forbidden', 'wi_o_sealing503', 'wi_o_running']) {
      assert.notEqual(jobOf(rig.r, wi), null, `${wi} was dropped`);
    }
    assert.equal(jobOf(rig.r, 'wi_o_forbidden')?.state, StateEndPending, 'another refusal stays parked (out of scope)');
    assert.equal(rig.hub.verifyCount('wi_o_running'), 0, 'a running record is the live paths\' business');
    assert.deepEqual(rig.scene.quarantined, []);
    assert.equal(rig.events.filter((e) => e.kind === EventWorkItemGone).length, 0);
    assert.deepEqual(rig.hub.endWIs, []);
  } finally {
    await rig.cleanup();
  }
});
