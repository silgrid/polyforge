// Gate G3 of the recovery lane, kill -9 K1–K4: a real station process (testdata/station.ts: the real recovery lane,
// capsule scene and capsule git; a file-backed hub; a fake driver whose dispatches are real setsid agent processes)
// is killed with SIGKILL — from outside, or at a named crash point through PF_CRASH_AT — and the next station process
// over the same directory must carry the work item to its end with each step committed and handed off (accepted)
// exactly once, no orphan left alive, one terminal SessionEnd. K1 kill -9 before the hand-off (the orphan is reaped by
// its journaled pid+starttime, the step re-dispatched under the next spawn), K2 crash once the ledger accepted (settled
// from the ledger, not re-dispatched), K3 crash after the commit (the trailer adopted, no second commit), K4 crash with
// only the call line written (re-dispatched). The other G3 cases: g3-claim.test.ts, g3-wrap.test.ts.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { readLedger } from './testdata/fakedriver.ts';
import { readHub } from './testdata/filehub.ts';
import {
  alive, assertExactlyOnce, capsuleOf, exists, journalOf, records, setup, station, teardown, trailers,
} from './stationrig.ts';

test('G3 K1: kill -9 before the hand-off — the orphan is reaped, s1 re-dispatched at spawn 2, one accept, one commit', { timeout: 180_000 }, async () => {
  const wi = 'wi_k1';
  const sc = await setup([wi]);
  try {
    const hold = join(sc.dir, 'hold-never');
    let orphan = 0;
    const first = await station(sc, 'start', [wi], {
      hold,
      killWhen: async () => {
        // the dispatch is live under a durable RUNNING record (the claim window is its own test below)
        if (!(await records(sc)).some((x) => x.work_item_id === wi && x.state === 'running')) return false;
        const j = (await journalOf(sc, wi)).find((e) => e.step === 's1' && e.spawn === 1);
        if (j === undefined || !alive(j.pid)) return false;
        orphan = j.pid;
        return true;
      },
    });
    assert.equal(first.signal, 'SIGKILL');
    assert.ok(orphan > 0 && alive(orphan), 'the spawn-1 agent outlived its station (an orphan)');
    assert.equal(await exists(join(capsuleOf(sc, wi), 'runtime-state', 'handoff-s1-1.req')), false, 'killed before its hand-off');
    const second = await station(sc, 'restart', []);
    assert.equal(second.code, 0, 'the restarted station carried it to its end');
    assert.equal(alive(orphan), false, 'the orphan was reaped');
    await assertExactlyOnce(sc);
    assert.equal(trailers(sc, wi)[0], `${wi}/s1/2`, 'step 1 committed from its spawn-2 re-dispatch');
    const s1 = (await readLedger(capsuleOf(sc, wi))).filter((l) => l.step === 's1');
    assert.deepEqual(s1.map((l) => `${l.kind}@${l.spawn_n}`), ['call@2', 'result@2'], 'the orphan never handed off');
  } finally {
    await teardown(sc);
  }
});

test('G3 K1 (claim window): kill -9 between the engine start and the RUNNING persist — the claim replays into a fresh scene, the orphan is reaped, once', { timeout: 180_000 }, async () => {
  const wi = 'wi_k1cw';
  const sc = await setup([wi]);
  try {
    let orphan = 0;
    const first = await station(sc, 'start', [wi], {
      hold: join(sc.dir, 'hold-never'),
      startHoldMs: 3_000,
      killWhen: async () => {
        if ((await records(sc)).length > 0) return false; // still inside the claim: only the claiming journal is durable
        const j = (await journalOf(sc, wi)).find((e) => e.step === 's1' && e.spawn === 1);
        if (j === undefined || !alive(j.pid)) return false;
        orphan = j.pid;
        return true;
      },
    });
    assert.equal(first.signal, 'SIGKILL');
    assert.deepEqual(await records(sc), [], 'no RUNNING record yet');
    assert.ok(orphan > 0 && alive(orphan));
    assert.equal((await station(sc, 'restart', [])).code, 0);
    assert.equal(alive(orphan), false, 'the orphan was reaped (env-marker sweep: the placeholder names no capsule)');
    await assertExactlyOnce(sc);
    const claims = readHub(sc.dir).claims;
    assert.equal(claims.length, 2, 'the journaled claim replayed');
    assert.equal(claims[0], claims[1], 'under the same session');
    const { readdir } = await import('node:fs/promises');
    assert.ok((await readdir(join(sc.dir, 'ws', 'capsules'))).some((n) => n.startsWith(wi + '.quarantined.')), 'the half-started scene was moved aside');
  } finally {
    await teardown(sc);
  }
});

for (const [k, point, s1Spawn, s1Ledger] of [
  ['K2', 'stepcall.result:s1', 1, ['call@1', 'result@1']],
  ['K3', 'driver.committed:s1', 1, ['call@1', 'result@1']],
  ['K4', 'stepcall.call:s1', 2, ['call@1', 'call@2', 'result@2']],
] as const) {
  test(`G3 ${k}: PF_CRASH_AT=${point} — the restart settles step 1 exactly once (commit from spawn ${s1Spawn})`, { timeout: 180_000 }, async () => {
    const wi = 'wi_' + k.toLowerCase();
    const sc = await setup([wi]);
    try {
      const first = await station(sc, 'start', [wi], { crashAt: point });
      assert.equal(first.signal, 'SIGKILL', `the station died at ${point}`);
      const second = await station(sc, 'restart', []);
      assert.equal(second.code, 0);
      await assertExactlyOnce(sc);
      assert.equal(trailers(sc, wi)[0], `${wi}/s1/${s1Spawn}`);
      const s1 = (await readLedger(capsuleOf(sc, wi))).filter((l) => l.step === 's1');
      assert.deepEqual(s1.map((l) => `${l.kind}@${l.spawn_n}`), [...s1Ledger]);
    } finally {
      await teardown(sc);
    }
  });
}
