// The spawn journal's access record (polyforge#286 dev.31 AUTH-STEP-RUN): written only for a step that declares
// access (an omitempty object beside `language`), read back per dispatch (the last line of the dispatch wins, like
// its language); a line without one — every line dev.30 wrote — reads null.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { marshal } from '../src/contract/index.ts';
import { DirRuntimeState, SpawnJournalEntry, SpawnJournalFile, dispatchAccess, readSpawnJournal } from '../src/capsule/index.ts';

const T = { timeout: 5_000 };

test('dispatchAccess: the dispatch\'s last recorded access; null without one; the key is omitted when absent', T, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'capsule-access-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, DirRuntimeState));
  const access = { files: 'read-only', network: 'off', deny: ['push'] };
  const lines = [
    marshal(SpawnJournalEntry, { step_id: 'review', spawn_n: 1, language: 'en' }),
    marshal(SpawnJournalEntry, { step_id: 'review', spawn_n: 2, language: 'en', access }),
    marshal(SpawnJournalEntry, { step_id: 'review', spawn_n: 3, access: { ...access, degraded: [{ key: 'network', value: 'open', reason: 'step-pi-network-open' }] } }),
  ];
  assert.ok(!lines[0]!.includes('access'), 'an undeclared line carries no access key');
  assert.equal(lines[1], '{"at":"","work_item":"","step_id":"review","spawn_token":"","pid":0,"started_at":"","session_handle":"","spawn_n":2,"resume":false,"transcript":"","language":"en","access":{"files":"read-only","network":"off","deny":["push"]}}');
  writeFileSync(join(dir, DirRuntimeState, SpawnJournalFile), lines.join('\n') + '\n');
  assert.equal(await dispatchAccess(dir, 'review', 1), null);
  assert.deepEqual(await dispatchAccess(dir, 'review', 2), access);
  assert.equal((await dispatchAccess(dir, 'review', 3))?.degraded?.[0]?.reason, 'step-pi-network-open');
  assert.equal(await dispatchAccess(dir, 'build', 2), null);
  assert.equal(await dispatchAccess(join(dir, 'absent'), 'review', 2), null);
  assert.equal((await readSpawnJournal(dir)).length, 3);
});
