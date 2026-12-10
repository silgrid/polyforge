// Gate G3 of the recovery lane (the rig and its exactly-once check: g3-kill.test.ts, stationrig.ts): the runtime's
// crash points of the wrap's seal, a persisted pause and a quarantine (seal.*, pause.persisted, quarantine.between).

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadState } from '@polyforge/pf-engine/runtime/state';
import { readHub, writeHub } from './testdata/filehub.ts';
import {
  alive, assertExactlyOnce, capsuleOf, exists, journalOf, liveAgents, records, setup, station, teardown,
} from './stationrig.ts';

for (const point of ['seal.committing', 'seal.pushed', 'seal.ended']) {
  test(`G3 ${point}: the wrap killed mid-seal finishes at restart with one SessionEnd(wrapped)`, { timeout: 180_000 }, async () => {
    const wi = 'wi_' + point.replace('.', '_');
    const sc = await setup([wi]);
    try {
      assert.equal((await station(sc, 'start', [wi], { crashAt: point })).signal, 'SIGKILL');
      const recs = (await loadState(join(sc.dir, 'data', 'runtime-state.json'))).jobs ?? [];
      assert.equal(recs[0]?.state, 'sealing', 'the crash left a sealing record');
      assert.equal((await station(sc, 'restart', [])).code, 0);
      await assertExactlyOnce(sc);
    } finally {
      await teardown(sc);
    }
  });
}

test('G3 pause.persisted: the pause replays once at restart, stays paused, and resumes to the end after the operator\'s resume', { timeout: 240_000 }, async () => {
  const wi = 'wi_pp';
  const sc = await setup([wi]);
  try {
    assert.equal((await station(sc, 'pause', [wi], { crashAt: 'pause.persisted' })).signal, 'SIGKILL');
    assert.deepEqual(readHub(sc.dir).ends, [], 'the crash came before SessionEnd(paused)');
    assert.equal((await station(sc, 'restart', [])).code, 0);
    let hub = readHub(sc.dir);
    assert.deepEqual(hub.ends, [`${wi} paused`], 'the pending pause replayed exactly once');
    assert.equal(hub.items[wi]?.cleanPause, true);
    assert.equal(((await loadState(join(sc.dir, 'data', 'runtime-state.json'))).jobs ?? [])[0]?.state, 'paused', 'the paused record is retained');
    // the operator's `pf answer` clears clean_pause at the hub; the next station start attaches and continues
    hub = readHub(sc.dir);
    hub.items[wi]!.cleanPause = false;
    writeHub(sc.dir, hub);
    assert.equal((await station(sc, 'restart', [])).code, 0);
    assert.equal(readHub(sc.dir).attaches.length, 1, 'one attach under the retained session');
    await assertExactlyOnce(sc);
  } finally {
    await teardown(sc);
  }
});

test('G3 quarantine.between: a release killed between the git-dir move and the worktree move finishes at the next start', { timeout: 180_000 }, async () => {
  const wi = 'wi_qb';
  const sc = await setup([wi]);
  try {
    // a live work item whose station dies under it…
    const first = await station(sc, 'start', [wi], {
      hold: join(sc.dir, 'hold-never'),
      killWhen: async () =>
        (await records(sc)).some((x) => x.work_item_id === wi && x.state === 'running') &&
        (await journalOf(sc, wi)).some((e) => e.step === 's1' && alive(e.pid)),
    });
    assert.equal(first.signal, 'SIGKILL');
    // …and another session takes it over at the hub while it is down
    const hub = readHub(sc.dir);
    hub.items[wi]!.held = 'f'.repeat(64);
    writeHub(sc.dir, hub);
    // the restart releases it (notOurs → supersede → quarantine) and dies between the two moves
    assert.equal((await station(sc, 'restart', [], { crashAt: 'quarantine.between' })).signal, 'SIGKILL');
    const capsules = join(sc.dir, 'ws', 'capsules');
    assert.ok(await exists(join(capsuleOf(sc, wi), '.git')), 'the worktree had not moved yet');
    assert.equal((await loadState(join(sc.dir, 'data', 'runtime-state.json'))).jobs?.length, 1, 'the record is still there');
    assert.equal((await station(sc, 'restart', [])).code, 0);
    assert.deepEqual(readHub(sc.dir).ends, [], 'a release is no hub transition');
    assert.equal(readHub(sc.dir).items[wi]?.held, 'f'.repeat(64), 'the other session keeps it');
    assert.deepEqual((await loadState(join(sc.dir, 'data', 'runtime-state.json'))).jobs ?? [], [], 'the record is dropped');
    const { readdir } = await import('node:fs/promises');
    const left = await readdir(capsules);
    assert.ok(!left.includes(wi), 'the live capsule path is free');
    const moved = left.filter((n) => n.startsWith(wi + '.quarantined.'));
    assert.equal(moved.length, 1, 'the worktree is quarantined');
    const pointer = (await readFile(join(capsules, moved[0]!, '.git'), 'utf8')).trim().replace(/^gitdir: /, '');
    assert.ok(await exists(join(pointer, 'HEAD')), 'its .git still names its (quarantined) git-dir');
    assert.deepEqual(await liveAgents(sc), [], 'no agent process left alive');
  } finally {
    await teardown(sc);
  }
});
