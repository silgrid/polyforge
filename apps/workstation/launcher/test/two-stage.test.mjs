// carries: apps/workstation/launcher/*.mjs with cmd/bootloader, internal/bootloader
// Two-stage integration (M-design §7.2): the real stage 0 (the Go bootloader, which takes the supervisor lock itself,
// PF_BOOT_TEST_SCALE=0.2) with the real stage 1 (this launcher inside every signed release), the fake pf / station,
// and a signed channel, in a private network and mount namespace (hub-run.mjs). The cases are split over four files
// that run at once: two-stage-switch, two-stage (revert and fallback), two-stage-revert-loss, two-stage-hub.
// This file: online and offline revert (restoring the snapshot of a store the older pf refuses, keeping one it accepts:
// 附录 C1) and a fallback.
import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { bootloader } from './fixtures.mjs';
import { commands, hubRun, owner } from './hub-run.mjs';

const real = { stage0File: bootloader() };
const noTransition = run => assert.rejects(stat(join(run.state, 'components/transition.json')), { code: 'ENOENT' });

test('online and offline revert through the real stage 0 bring back the previous release and its hub data', async t => {
  const run = await hubRun(t, { ...real, env: owner, plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] },
    { do: 'write', path: 'aihub/data/aihub.db', value: 'written under dev.3\n', append: true },
    { do: 'cli', args: ['revert', '--expect-current', '$current', '--to', '$previous'] },
    { do: 'read', path: 'aihub/data/aihub.db' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'stop' },
    // Offline: the container is stopped, stage 0 takes the lock itself and runs the target's settle.mjs.
    { do: 'cli', args: ['revert', '--expect-current', '$current', '--to', '$previous'] },
    { do: 'cli', args: ['status'] }, { do: 'read', path: 'aihub/data/aihub.db' },
  ] });
  const [first, online, afterOnline, second, , offline, status, afterOffline] = run.out;
  assert.deepEqual(first.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  assert.deepEqual([online.code, online.stdout.status, online.stdout.mode, online.stdout.current.version], [0, 'reverted', 'online', '0.3.0-dev.2'],
    JSON.stringify(online));
  assert.equal(afterOnline.value, 'store\n');
  assert.deepEqual(second.stdout, { status: 'upgraded', version: '0.3.0-dev.3' });
  assert.deepEqual([offline.code, offline.stdout.status, offline.stdout.mode, offline.stdout.current.version], [0, 'reverted', 'offline', '0.3.0-dev.2'],
    JSON.stringify(offline));
  assert.deepEqual([status.stdout.live, status.stdout.selection.current.version, status.stdout.selection.previous], [false, '0.3.0-dev.2', null]);
  assert.equal(afterOffline.value, 'store\n');
  await noTransition(run);
});

// 附录 C1 (AHREV): the same two reverts when dev.3 changed no schema (nextSchema v0.3.0): dev.2's pf accepts the store, so
// both keep what dev.3 wrote, and nothing goes to quarantine.
test('online and offline revert through the real stage 0 keep the hub data the previous release\'s pf accepts', async t => {
  const run = await hubRun(t, { ...real, env: owner, nextSchema: ['v0.3.0'], plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] },
    { do: 'write', path: 'aihub/data/aihub.db', value: 'written under dev.3\n', append: true },
    { do: 'cli', args: ['revert', '--expect-current', '$current', '--to', '$previous'] },
    { do: 'read', path: 'aihub/data/aihub.db' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] },
    { do: 'write', path: 'aihub/data/aihub.db', value: 'written under dev.3 again\n', append: true }, { do: 'stop' },
    { do: 'cli', args: ['revert', '--expect-current', '$current', '--to', '$previous'] },
    { do: 'cli', args: ['status'] }, { do: 'read', path: 'aihub/data/aihub.db' },
  ] });
  const [first, online, afterOnline, second, , offline, status, afterOffline] = run.out;
  assert.deepEqual(first.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  assert.deepEqual([online.code, online.stdout.status, online.stdout.mode, online.stdout.current.version], [0, 'reverted', 'online', '0.3.0-dev.2'],
    JSON.stringify(online));
  assert.equal(afterOnline.value, 'store\nwritten under dev.3\n');
  assert.match(run.diagnostics, /launcher aihub-kept/);
  assert.deepEqual(second.stdout, { status: 'upgraded', version: '0.3.0-dev.3' });
  assert.deepEqual([offline.code, offline.stdout.status, offline.stdout.mode, offline.stdout.current.version], [0, 'reverted', 'offline', '0.3.0-dev.2'],
    JSON.stringify(offline));
  assert.deepEqual([status.stdout.selection.current.version, status.stdout.selection.previous], ['0.3.0-dev.2', null]);
  assert.equal(afterOffline.value, 'store\nwritten under dev.3\nwritten under dev.3 again\n');
  await assert.rejects(stat(join(run.hub, 'quarantine')), { code: 'ENOENT' });
  // No restore ran; the snapshots of both upgrades are kept (the newest two).
  assert.equal(commands(run).filter(item => item.startsWith('restore')).length, 0);
  assert.equal((await readdir(join(run.hub, 'snapshots'))).length, 2);
  await noTransition(run);
});

// §I1.14 through the real stage 0: dev.3's tree no longer matches its signed digest, which stage 0 treats as a crash loop
// (§I1.15) and falls back to dev.2; dev.2's revertHub keeps the store its pf accepts (附录 C1).
test('a fallback through the real stage 0 keeps the hub data the previous release\'s pf accepts', async t => {
  const run = await hubRun(t, { ...real, env: owner, nextSchema: ['v0.3.0'], plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] },
    { do: 'write', path: 'aihub/data/aihub.db', value: 'written under dev.3\n', append: true }, { do: 'stop' },
    { do: 'write', path: 'components/releases/$current/station/src.ts', value: 'tampered\n' },
    { do: 'start', until: 'launcher switch-committed' }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  const [upgrade, , status] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  assert.match(run.diagnostics, /bootloader fallback [\s\S]*launcher aihub-kept[\s\S]*launcher switch-committed/);
  assert.deepEqual([run.bootState.lastOutcome.kind, run.bootState.lastOutcome.outcome], ['fallback', 'fallback']);
  assert.deepEqual([run.selection.current.version, run.selection.previous, run.selection.pending], ['0.3.0-dev.2', null, null]);
  assert.equal(status.stdout.state, 'running');
  assert.equal(await readFile(join(run.hub, 'data/aihub.db'), 'utf8'), 'store\nwritten under dev.3\n');
  await assert.rejects(stat(join(run.hub, 'quarantine')), { code: 'ENOENT' });
  await noTransition(run);
});
