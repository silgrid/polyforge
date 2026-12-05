// redgreen.test.ts — D1d's first red→green slice (polyforge#286 dev.29): one start → claim → dispatch (the fake
// engine) → seal, through the runtime core alone (Go: runtime_test.go TestStartStopEndToEnd, its runtime half;
// the capsule layout half is D1f's materialize).

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  FinishWrapped, RTFinished, RTStarted, sessionFingerprint, start, stop,
} from '@polyforge/pf-engine/runtime/core';
import { StateRunning, jobOf, loadState } from '@polyforge/pf-engine/runtime/state';
import { newTestRuntime, testCapsuleDir } from './helpers.ts';

test('TestStartStopEndToEnd', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  const { r, hub, engine, scene, toOB } = rig;
  try {
    const wi = 'wi_e2e';
    await start(r, null, wi, {});

    // the claim: journaled secret, one hub claim, the job RUNNING at spawn 1 behind the fake engine
    assert.equal(hub.claimCount(), 1);
    const secret = hub.claims[0]!.session_id;
    assert.match(secret, /^[0-9a-f]{64}$/);
    assert.equal(hub.claims[0]!.machine_id, 'm-test');
    const j = jobOf(r, wi);
    assert.ok(j);
    assert.equal(j.state, StateRunning);
    assert.equal(j.spawnN, 1);
    assert.equal(engine.starts.length, 1);
    assert.equal(engine.starts[0]!.wi, wi);
    assert.equal(engine.starts[0]!.sessionHandle, sessionFingerprint(secret));
    assert.equal(j.capsuleDir, testCapsuleDir(rig, wi));
    assert.deepEqual(scene.prepared, [wi]);

    // RTStarted carries the derivation counter and the in-process secret
    const started = toOB.drain();
    assert.equal(started.length, 1);
    assert.equal(started[0]!.kind, RTStarted);
    assert.equal(started[0]!.work_item, wi);
    assert.equal(started[0]!.spawn_n, 1);
    assert.equal(started[0]!.session_id, secret);

    // runtime-state.json holds the one record with the session identity; the claiming journal is settled
    const st = await loadState(r.statePath);
    assert.equal(st.jobs?.length, 1);
    const rec = st.jobs![0]!;
    assert.equal(rec.work_item_id, wi);
    assert.equal(rec.session_id, secret);
    assert.equal(rec.session_fingerprint, sessionFingerprint(secret));
    assert.equal(rec.spawn_n, 1);
    assert.equal(rec.clean_pause, false);
    const journal = JSON.parse(await readFile(join(r.cfg.dataDir ?? '', 'claiming.json'), 'utf8')) as { items: Record<string, unknown> };
    assert.deepEqual(Object.keys(journal.items ?? {}), []);

    // Stop: kill → seal push → session-end(wrapped) → read-only seal → DONE, dropped → RTFinished(wrapped)
    await stop(r, null, wi, FinishWrapped);
    assert.equal(engine.handles[0]!.done(), true, 'the stopped engine was torn down');
    assert.deepEqual(scene.commits, [{ wi, message: 'seal: wrapped' }]);
    assert.equal(hub.endCount(), 1);
    assert.equal(hub.lastEnd()!.status, FinishWrapped);
    assert.equal(hub.lastEnd()!.session_id, secret);
    assert.deepEqual(scene.sealed, [testCapsuleDir(rig, wi)]);
    const fin = toOB.drain();
    assert.equal(fin.length, 1);
    assert.equal(fin[0]!.kind, RTFinished);
    assert.equal(fin[0]!.reason, FinishWrapped);
    assert.equal(jobOf(r, wi), null);
    assert.deepEqual((await loadState(r.statePath)).jobs, []);
    assert.ok(rig.revoked.includes(wi), 'the work item\'s tokens died with its close');
  } finally {
    await rig.cleanup();
  }
});
