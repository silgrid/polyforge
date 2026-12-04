// crash.test.ts — gate G3 for the submit queue (polyforge#286 dev.29 E4): the replay's crash point
// `queue.replay:<i>` (Go modes.go:634). A station killed (SIGKILL, PF_CRASH_AT) at any kept entry of the replay has
// not rewritten the queue file yet; the next start replays it again — every accepted submit is still there, none
// twice. The replay runs in a child process with a scrubbed environment (HOME and the data dir in a temp dir).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHILD = fileURLToPath(new URL('./fixtures/replaychild.ts', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/go-submit-queue.json', import.meta.url));
const T = { timeout: 60_000 };

function tempDir(t: { after(fn: () => void): void }): string {
  const d = mkdtempSync(join(tmpdir(), 'e4-crash-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

function replay(home: string, dataDir: string, crashAt: string, auto: 'on' | 'off', ...held: string[]) {
  const env: Record<string, string> = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config') };
  if (crashAt !== '') env['PF_CRASH_AT'] = crashAt;
  return spawnSync(process.execPath, ['--conditions=source', CHILD, dataDir, auto, ...held], { env, encoding: 'utf8', timeout: 30_000 });
}

for (const i of [0, 1, 2, 3]) {
  test(`G3 queue.replay:${i}: killed mid-replay, the next start replays every accepted submit exactly once`, T, (t) => {
    const home = tempDir(t);
    const dir = mkdtempSync(join(home, 'data-'));
    copyFileSync(FIXTURE, join(dir, 'submit-queue.json'));
    const before = readFileSync(join(dir, 'submit-queue.json'));
    const crashed = replay(home, dir, `queue.replay:${i}`, 'on');
    assert.equal(crashed.signal, 'SIGKILL', `the crash point did not fire: status ${crashed.status} ${crashed.stderr}`);
    assert.equal(crashed.stdout, '');
    assert.deepEqual(readFileSync(join(dir, 'submit-queue.json')), before, 'the queue file changed before the one write');
    const again = replay(home, dir, '', 'on');
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(JSON.parse(again.stdout).order, ['wi_urgent', 'wi_chat', 'wi_auto', 'wi_low']);
    // the one write landed: the same four entries, each once
    const after = JSON.parse(readFileSync(join(dir, 'submit-queue.json'), 'utf8')) as { entries: Array<{ work_item_id: string }> };
    assert.deepEqual(after.entries.map((e) => e.work_item_id).sort(), ['wi_auto', 'wi_chat', 'wi_low', 'wi_urgent']);
    // a crash point the replay does not reach (beyond the entries) changes nothing either
    const third = replay(home, dir, 'queue.replay:9', 'on');
    assert.equal(third.status, 0, third.stderr);
    assert.deepEqual(JSON.parse(third.stdout).order, ['wi_urgent', 'wi_chat', 'wi_auto', 'wi_low']);
  });
}

test('G3 queue.replay with drops: a crash after a drop loses no kept entry and the dropped one stays dropped', T, (t) => {
  const home = tempDir(t);
  const dir = mkdtempSync(join(home, 'data-'));
  copyFileSync(FIXTURE, join(dir, 'submit-queue.json'));
  // auto off drops wi_auto (index 2); wi_chat is held running (dropped); the kept indexes are 0 (wi_low) and 3
  const crashed = replay(home, dir, 'queue.replay:3', 'off', 'wi_chat=running');
  assert.equal(crashed.signal, 'SIGKILL');
  const again = replay(home, dir, '', 'off', 'wi_chat=running');
  assert.equal(again.status, 0, again.stderr);
  const out = JSON.parse(again.stdout) as { order: string[]; events: string[] };
  assert.deepEqual(out.order, ['wi_urgent', 'wi_low']);
  assert.deepEqual(out.events, ['submit_dropped:wi_chat', 'submit_dropped:wi_auto']);
  // the rewrite carries only the kept entries: the next start drops nothing again
  const third = replay(home, dir, '', 'off');
  assert.deepEqual(JSON.parse(third.stdout), { order: ['wi_urgent', 'wi_low'], events: [] });
});
