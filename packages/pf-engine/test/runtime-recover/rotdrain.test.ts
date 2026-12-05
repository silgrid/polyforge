// rotdrain.test.ts — the runtime half of the forced key rotation (polyforge#286 dev.31 ROTDRAIN): after a Cell switched
// to a new api_key because the AIHub refused the old one (an `aihub delete` left an empty store, or the key was
// reissued), every held record is verified once on its own actor. Only the typed missing-work-item answer (CORE-404)
// releases a record — killed, capsule quarantined, record dropped, one work_item_gone event, nothing sent to the AIHub,
// nothing retried; a match, an outage, another refusal or another holder change nothing. The station's mark of a
// rotation still being checked (cfg.rotationReverify) makes the start's reconciliation release a CORE-404 the same way;
// without the mark a CORE-404 at restart keeps the W72 park (the ordinary semantics are pinned here too).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { protocol } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import { EventCloseRefused, FinishSuperseded, RTFinished } from '@polyforge/pf-engine/runtime/core';
import { EventSessionVerifyOutage, EventWorkItemGone, restart } from '@polyforge/pf-engine/runtime/recover';
import {
  StateEndPending, StatePaused, StateRunning, StateSealing, jobOf, loadState, type JobState, type jobRecord,
} from '@polyforge/pf-engine/runtime/state';
import {
  installOldAgent, newTestRuntime, recordOf, seedJob, settleOps, sleep, testCapsuleDir, writeStateFile, type Rig,
} from './helpers.ts';
import { mkdir } from 'node:fs/promises';

const T = { timeout: 30_000 };
const gone = (wi: string): PfError => new PfError('CORE-404', `work item ${wi}`);

function released(rig: Rig): string[] {
  return rig.toOB
    .drain()
    .filter((m: protocol.RTMsg) => m.kind === RTFinished && m.reason === FinishSuperseded)
    .map((m) => m.work_item);
}

async function persisted(rig: Rig): Promise<string[]> {
  return ((await loadState(rig.r.statePath)).jobs ?? []).filter((x): x is jobRecord => x !== null).map((x) => x.work_item_id);
}

/** One held job of wi in state st (a live Run on it when live), its session held at the hub unless gone. */
async function held(rig: Rig, wi: string, st: JobState, live = false): Promise<void> {
  const j = await seedJob(rig, wi);
  j.state = st;
  if (live) installOldAgent(j);
  rig.hub.hold(wi, j.sessionID, st === StatePaused ? 'paused' : 'running');
}

test('TestPF286RotDrainReverifyReleasesGoneRecords: after a forced rotation, a CORE-404 record of any state is released once — killed, quarantined, dropped, no hub transition, no retry', T, async () => {
  const rig = await newTestRuntime();
  try {
    const cases: Array<[string, JobState, boolean]> = [
      ['wi_gone_asking', StateRunning, true], // a step that asked the owner: its driver Run waits, live
      ['wi_gone_running', StateRunning, false],
      ['wi_gone_paused', StatePaused, false],
      ['wi_gone_endpending', StateEndPending, false],
      ['wi_gone_sealing', StateSealing, false],
    ];
    for (const [wi, st, live] of cases) {
      await held(rig, wi, st, live);
      rig.hub.lookupErr.set(wi, gone(wi));
    }
    const n = await rig.r.lc.reverifyHeld(new AbortController().signal);
    assert.equal(n, cases.length, 'every CORE-404 record must be released');
    for (const [wi] of cases) {
      assert.equal(jobOf(rig.r, wi), null, `${wi} is still held`);
      assert.ok(rig.scene.quarantined.includes(testCapsuleDir(rig, wi)), `${wi}'s capsule was not quarantined`);
      const ev = rig.events.filter((e) => e.wi === wi && e.kind === EventWorkItemGone);
      assert.equal(ev.length, 1, `${wi}: one work_item_gone event`);
      assert.match(String(ev[0]?.body['detail'] ?? ''), /has no work item/);
    }
    assert.deepEqual(released(rig).sort(), cases.map(([wi]) => wi).sort(), 'each release is announced to observe once');
    assert.deepEqual(rig.hub.endWIs, [], 'a released record must send nothing to the AIHub');
    assert.deepEqual(await persisted(rig), [], 'the released records must leave runtime-state.json');
    assert.equal(rig.events.filter((e) => e.kind === EventSessionVerifyOutage || e.kind === EventCloseRefused).length, 0, 'no W72 park on the way');
    const calls = rig.hub.log.length;
    await sleep(300);
    assert.equal(rig.hub.log.length, calls, 'something retried behind the released records');
  } finally {
    await rig.cleanup();
  }
});

test('TestPF286RotDrainReverifyLeavesOtherAnswers: a match, an outage, another refusal and another holder change nothing', T, async () => {
  const rig = await newTestRuntime();
  try {
    await held(rig, 'wi_match', StateRunning, true);
    await held(rig, 'wi_match_paused', StatePaused);
    await held(rig, 'wi_outage', StatePaused);
    rig.hub.lookupErr.set('wi_outage', new Error('connect ECONNREFUSED 127.0.0.1:8420'));
    await held(rig, 'wi_forbidden', StateRunning);
    rig.hub.lookupErr.set('wi_forbidden', new PfError('CORE-403', 'forbidden'));
    await held(rig, 'wi_unavailable', StateEndPending);
    rig.hub.lookupErr.set('wi_unavailable', new PfError('CORE-503', 'unavailable'));
    await held(rig, 'wi_other_holder', StateRunning);
    rig.hub.hold('wi_other_holder', 'another-session', 'running');
    const n = await rig.r.lc.reverifyHeld(new AbortController().signal);
    assert.equal(n, 0);
    for (const wi of ['wi_match', 'wi_match_paused', 'wi_outage', 'wi_forbidden', 'wi_unavailable', 'wi_other_holder']) {
      assert.notEqual(jobOf(rig.r, wi), null, `${wi} was dropped`);
      assert.equal(rig.hub.verifyCount(wi) + (rig.hub.lookupErr.has(wi) ? 1 : 0) >= 1, true, `${wi} was not verified`);
    }
    assert.equal(jobOf(rig.r, 'wi_match_paused')?.state, StatePaused);
    assert.equal(jobOf(rig.r, 'wi_unavailable')?.state, StateEndPending);
    assert.deepEqual(rig.scene.quarantined, []);
    assert.equal(rig.events.length, 0, `no event expected, got ${JSON.stringify(rig.events.map((e) => e.kind))}`);
    assert.deepEqual(rig.hub.endWIs, []);
  } finally {
    await rig.cleanup();
  }
});

async function seedRecords(rig: Rig, recs: Array<[string, JobState]>): Promise<void> {
  const out: jobRecord[] = [];
  for (const [wi, st] of recs) {
    const rec = recordOf(rig, wi, { state: st, ...(st === StateSealing && { stop_reason: 'wrapped' }) });
    await mkdir(rec.capsule_dir, { recursive: true });
    out.push(rec);
    rig.hub.lookupErr.set(wi, gone(wi));
  }
  await writeStateFile(rig, out);
}

const restartCases: Array<[string, JobState]> = [
  ['wi_r_running', StateRunning],
  ['wi_r_paused', StatePaused],
  ['wi_r_endpending', StateEndPending],
  ['wi_r_sealing', StateSealing],
];

test('TestPF286RotDrainRestartReleasesGoneUnderTheMark: a start whose Cell still checks a forced rotation releases each CORE-404 record (a kill -9 before the check finished converges)', T, async () => {
  const rig = await newTestRuntime({ rotationReverify: () => true });
  try {
    await seedRecords(rig, restartCases);
    await restart(rig.r, new AbortController().signal);
    await settleOps(rig.r, 20_000);
    for (const [wi] of restartCases) {
      assert.equal(jobOf(rig.r, wi), null, `${wi} is still held`);
      assert.equal(rig.events.filter((e) => e.wi === wi && e.kind === EventWorkItemGone).length, 1, `${wi}: one work_item_gone`);
    }
    assert.equal(rig.events.filter((e) => e.kind === EventSessionVerifyOutage || e.kind === EventCloseRefused).length, 0, 'the mark must release, not park');
    assert.deepEqual(rig.hub.endWIs, [], 'nothing may reach the AIHub');
    assert.deepEqual(await persisted(rig), []);
    // the check the station then runs finds nothing left (the barrier clears the mark)
    assert.equal(await rig.r.lc.reverifyHeld(new AbortController().signal), 0);
  } finally {
    await rig.cleanup();
  }
});

test('TestPF286RotDrainRestartWithoutTheMarkStillParks: an ordinary start meeting CORE-404 keeps the W72 park (session_verify_outage; end_pending, never retried)', T, async () => {
  const rig = await newTestRuntime();
  try {
    await seedRecords(rig, restartCases);
    await restart(rig.r, new AbortController().signal);
    await settleOps(rig.r, 20_000);
    await sleep(300);
    for (const [wi] of restartCases) {
      assert.notEqual(jobOf(rig.r, wi), null, `${wi} was released without the mark`);
      assert.equal(rig.events.filter((e) => e.wi === wi && e.kind === EventWorkItemGone).length, 0);
      assert.equal(rig.events.filter((e) => e.wi === wi && e.kind === EventSessionVerifyOutage).length, 1, `${wi}: the refused verify is named once`);
    }
    assert.equal(jobOf(rig.r, 'wi_r_endpending')?.state, StateEndPending);
    assert.equal(jobOf(rig.r, 'wi_r_sealing')?.state, StateSealing);
    assert.equal(jobOf(rig.r, 'wi_r_running')?.state, StateEndPending, 'the ordinary blocked close rests end_pending');
    assert.deepEqual(rig.scene.quarantined, []);
  } finally {
    await rig.cleanup();
  }
});
