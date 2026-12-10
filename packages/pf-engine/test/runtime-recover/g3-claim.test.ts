// Gate G3 of the recovery lane (the rig and its exactly-once check: g3-kill.test.ts, stationrig.ts): 8 work items under
// three kill -9s, and the runtime's crash points around a close and a claim (bounded.closing, claim.*).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readLedger } from './testdata/fakedriver.ts';
import { readHub } from './testdata/filehub.ts';
import { STEPS, assertExactlyOnce, capsuleOf, setup, station, teardown } from './stationrig.ts';

test('G3: 8 work items under three kill -9s — every step committed and accepted exactly once, no orphan', { timeout: 600_000 }, async () => {
  const wis = Array.from({ length: 8 }, (_, i) => `wi_c${i}`);
  const sc = await setup(wis);
  try {
    const accepted = async (): Promise<number> => {
      let n = 0;
      for (const wi of wis) n += (await readLedger(capsuleOf(sc, wi))).filter((l) => l.kind === 'result').length;
      return n;
    };
    const killAfterProgress = async (): Promise<() => Promise<boolean>> => {
      const base = await accepted();
      return async () => (await accepted()) >= Math.min(base + 4, wis.length * STEPS.length - 1);
    };
    const kills: Array<NodeJS.Signals | null> = [];
    kills.push((await station(sc, 'start', wis, { killWhen: await killAfterProgress() })).signal);
    kills.push((await station(sc, 'restart', [], { killWhen: await killAfterProgress() })).signal);
    kills.push((await station(sc, 'restart', [], { killWhen: await killAfterProgress() })).signal);
    assert.deepEqual(kills, ['SIGKILL', 'SIGKILL', 'SIGKILL'], 'three kill -9s landed mid-flight');
    const last = await station(sc, 'restart', [], { timeoutMs: 180_000 });
    assert.equal(last.code, 0);
    await assertExactlyOnce(sc);
  } finally {
    await teardown(sc);
  }
});

test('G3 bounded.closing: a blocked close killed between its push and SessionEnd(blocked) ends blocked exactly once', { timeout: 180_000 }, async () => {
  const wi = 'wi_bc';
  const sc = await setup([wi], { [wi]: 'block' });
  try {
    const first = await station(sc, 'start', [wi], { crashAt: 'bounded.closing' });
    assert.equal(first.signal, 'SIGKILL');
    assert.deepEqual(readHub(sc.dir).ends, [], 'the crash came before the SessionEnd');
    const second = await station(sc, 'restart', []);
    assert.equal(second.code, 0);
    await assertExactlyOnce(sc, { [wi]: 'parked' });
  } finally {
    await teardown(sc);
  }
});

test('G3 claim.before-answer: the dead intention is dropped at restart; a later start claims afresh and finishes once', { timeout: 180_000 }, async () => {
  const wi = 'wi_cb';
  const sc = await setup([wi]);
  try {
    assert.equal((await station(sc, 'start', [wi], { crashAt: 'claim.before-answer' })).signal, 'SIGKILL');
    assert.equal((await station(sc, 'restart', [])).code, 0);
    assert.deepEqual(readHub(sc.dir).claims, [], 'the hub never saw a claim');
    assert.equal(readHub(sc.dir).items[wi]?.status, 'ready', 'still ready for the submit queue\'s replay');
    assert.equal((await station(sc, 'start', [wi])).code, 0);
    assert.equal(readHub(sc.dir).claims.length, 1);
    await assertExactlyOnce(sc);
  } finally {
    await teardown(sc);
  }
});

test('G3 claim.after-answer: the restart replays the same claim (same session) and finishes once', { timeout: 180_000 }, async () => {
  const wi = 'wi_ca';
  const sc = await setup([wi]);
  try {
    assert.equal((await station(sc, 'start', [wi], { crashAt: 'claim.after-answer' })).signal, 'SIGKILL');
    assert.equal((await station(sc, 'restart', [])).code, 0);
    const claims = readHub(sc.dir).claims;
    assert.equal(claims.length, 2, 'the replay re-sent the journaled claim');
    assert.equal(claims[0], claims[1], 'under the same session secret');
    await assertExactlyOnce(sc);
  } finally {
    await teardown(sc);
  }
});
