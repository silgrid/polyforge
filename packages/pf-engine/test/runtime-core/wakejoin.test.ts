// wakejoin.test.ts — the wake of a parked work item (a start carrying the owner's message) against the other
// turns of its queue: between `pf answer` opening the park's door at aihub and its wake reaching the station, the
// work item is ready there, so a pull may claim it first; and the park's own close may still be sealing. The
// windows are held open by gates on the fakes (the hub's claim and end, the clone), never by timing.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readAsks } from '@polyforge/pf-core/capsule';
import type { capsule } from '@polyforge/pf-core';
import { FinishBlocked, StartClaimed, StartJoined, start, stop } from '@polyforge/pf-engine/runtime/core';
import { StateClaiming, StateRunning, StateSealing, jobOf } from '@polyforge/pf-engine/runtime/state';
import { Gate, newTestRuntime, pending, testCapsuleDir, waitFor, within } from './helpers.ts';

const T = { timeout: 20_000 };

function ownerLine(text: string): capsule.AskLine {
  return { at: '2026-12-10T05:59:18.000Z', step: 'fix', spawn: 1, kind: 'message', text, by: 'owner' };
}

async function settled(p: Promise<unknown>): Promise<unknown> {
  try {
    return await p;
  } catch (err) {
    return err;
  }
}

test('a wake queued behind a pull that claimed the open door joins that run: no 409, no second claim, nothing written', T, async () => {
  const rig = await newTestRuntime();
  const { r, hub, engine } = rig;
  try {
    const wi = 'wi_wake_pull';
    hub.status.set(wi, 'ready'); // the door `pf answer` opened
    const claimGate = hub.hangCall('claim', wi);
    const pull = start(r, null, wi, {});
    await within(claimGate.entered(), 5_000, "the pull's claim at aihub");
    // the pull's claim turn is still at aihub: the work item holds no job yet, so the wake passes the start's
    // own checks and waits its turn behind the pull's
    const wake = start(r, null, wi, { ownerMessage: ownerLine('go') });
    assert.ok(await pending(wake), 'the wake waits for the turn queued before it');
    claimGate.open();
    assert.equal(await within(pull, 5_000, 'the pull'), StartClaimed);
    const got = await within(settled(wake), 5_000, 'the wake');
    assert.equal(got, StartJoined, `the wake: ${String(got)}`);
    assert.equal(jobOf(r, wi)?.state, StateRunning);
    assert.equal(hub.claimCount(), 1, 'the joined wake claims nothing');
    assert.equal(engine.starts.length, 1);
    assert.deepEqual(await readAsks(testCapsuleDir(rig, wi)), [], 'the caller relays the message to the run; the start writes none');
  } finally {
    await rig.cleanup();
  }
});

test("a wake meeting a pull's claim still cloning waits for the clone and joins the run", T, async () => {
  const rig = await newTestRuntime();
  const { r, hub } = rig;
  try {
    const wi = 'wi_wake_clone';
    hub.status.set(wi, 'ready');
    const clone = new Gate();
    rig.scene.cloneGates.set(wi, clone);
    const pull = start(r, null, wi, {});
    await waitFor(() => jobOf(r, wi)?.state === StateClaiming && jobOf(r, wi)?.claimCancel !== null, 5_000, `${wi} CLAIMING`);
    const wake = start(r, null, wi, { ownerMessage: ownerLine('go') });
    assert.ok(await pending(wake), 'the wake waits for the claim turn');
    clone.open();
    assert.equal(await within(pull, 5_000, 'the pull'), StartClaimed);
    const got = await within(settled(wake), 5_000, 'the wake');
    assert.equal(got, StartJoined, `the wake: ${String(got)}`);
    assert.equal(hub.claimCount(), 1);
  } finally {
    await rig.cleanup();
  }
});

test("a wake arriving while the park's close is still sealing claims once the close settled, with the message", T, async () => {
  const rig = await newTestRuntime();
  const { r, hub } = rig;
  try {
    const wi = 'wi_wake_sealing';
    await start(r, null, wi, {});
    const endGate = hub.hangCall('end', wi);
    const closing = stop(r, null, wi, FinishBlocked);
    await within(endGate.entered(), 5_000, "the close's session end at aihub");
    assert.equal(jobOf(r, wi)?.state, StateSealing);
    const wake = start(r, null, wi, { ownerMessage: ownerLine('the flaky test is fixed, run it again') });
    assert.ok(await pending(wake), 'the wake waits for the close');
    endGate.open();
    await within(closing, 5_000, 'the close');
    const got = await within(settled(wake), 5_000, 'the wake');
    assert.equal(got, StartClaimed, `the wake: ${String(got)}`);
    assert.equal(hub.claimCount(), 2, 'the first claim, then the wake');
    assert.equal(jobOf(r, wi)?.state, StateRunning);
    const asks = await readAsks(testCapsuleDir(rig, wi));
    assert.deepEqual(asks.map((l) => l.text), ['the flaky test is fixed, run it again']);
  } finally {
    await rig.cleanup();
  }
});

test('a start without a message still refuses a work item already active here (DAEMON-409)', T, async () => {
  const rig = await newTestRuntime();
  const { r } = rig;
  try {
    const wi = 'wi_wake_plain';
    await start(r, null, wi, {});
    await assert.rejects(start(r, null, wi, {}), (err: Error) => {
      assert.match(err.message, /wi_wake_plain already active \(state running\)/);
      return true;
    });
  } finally {
    await rig.cleanup();
  }
});
