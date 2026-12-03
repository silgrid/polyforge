// carries: v0.3.0/workstation/launcher/*.mjs with v0.3.0/workstation/boot/bootloader.mjs
// Two-stage integration (M-design §7.2): the real stage 0 (boot/bootloader.mjs as bundle.mjs, the supervisor lock held
// as boot-station.sh holds it, PF_BOOT_TEST_SCALE=0.2) with the real stage 1 (this launcher inside every signed
// release), the fake pf / station, and a signed channel, in a private network and mount namespace. Covers the seedless
// first boot (the channel's Bundle downloaded by stage 0, boot/CONTRACT.md 附录 B2), an upgrade committed through stage 0, a candidate that cannot load, a candidate that fails health
// with the hub restored by the old release, a power loss mid-trial, online and offline revert, the channel's Bundle
// taken over a dev.22–25 volume as the candidate that fosters it (附录 B3), and (as root) run-pf becoming PF_STATION_USER — ported from the dev.25 runtime.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bootloader, channelKey, fixturePf, fixtureTree, launcherFiles, makeImage, publish, releaseTree, skipHub, writeFiles } from './fixtures.mjs';
import { commands, hubRun } from './hub-run.mjs';

const owner = { PF_STATION_AIHUB_DEFAULT: 'on', PF_STATION_OWNER_LOGIN: 'alice', PF_STATION_OWNER_NAME: 'Alice Example' };
const real = { stage0File: bootloader };
const noTransition = run => assert.rejects(stat(join(run.state, 'components/transition.json')), { code: 'ENOENT' });

test('first boot downloads the signed channel Bundle and an upgrade commits through the real stage 0', { skip: skipHub }, async t => {
  const run = await hubRun(t, { ...real, env: owner, plan: [
    { do: 'start' }, { do: 'probe' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'probe' },
    { do: 'cli', args: ['aihub', 'status'] }, { do: 'cli', args: ['check'] }, { do: 'stop' },
  ] });
  const [before, upgrade, after, status, checked, stopped] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  assert.deepEqual([before.station, after.station, status.stdout.state, stopped.exit, stopped.left], ['old', 'new', 'running', 0, 0]);
  assert.deepEqual([run.selection.current.version, run.selection.previous.version, run.selection.pending], ['0.3.0-dev.3', '0.3.0-dev.2', null]);
  assert.deepEqual([checked.stdout.current, checked.stdout.upgradable, checked.stdout.blocked], ['0.3.0-dev.3', false, null]);
  assert.deepEqual(commands(run).slice(5), ['snapshot@v0.2.4', 'check@v0.2.5', 'migrate@v0.2.5', 'serve@v0.2.5']);
  assert.match(run.diagnostics, /bootloader release-install[\s\S]*bootloader switch [\s\S]*bootloader trial-commit[\s\S]*launcher switch-committed/);
  assert.deepEqual([run.bootState.lastOutcome.outcome, run.bootState.state], ['upgraded', 'stopped']);
  // The installed candidate carries the channel envelope as .release.json (stage 0 verified it before the trial).
  const installed = JSON.parse(await readFile(join(run.state, 'components/releases', run.selection.current.id, '.release.json'), 'utf8'));
  assert.deepEqual(Object.keys(installed).sort(), ['envelope', 'schema']);
  await noTransition(run);
});

test('a candidate whose stage 1 cannot load is rolled back by the real stage 0 and the snapshot is dropped', { skip: skipHub }, async t => {
  const run = await hubRun(t, { ...real, env: owner, nextLauncher: 'export const broken = ;\n', plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  const [upgrade, status] = run.out;
  assert.equal(upgrade.stdout.status, 'rolled-back', run.diagnostics);
  assert.equal(upgrade.stdout.version, '0.3.0-dev.2');
  assert.match(upgrade.stdout.reason, /^trial-/);
  assert.deepEqual(commands(run).slice(5), ['snapshot@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4']);
  assert.equal(status.stdout.state, 'running');
  assert.equal(await readFile(join(run.hub, 'data/aihub.db'), 'utf8'), 'store\n');
  assert.deepEqual([run.selection.current.version, run.selection.pending], ['0.3.0-dev.2', null]);
  await noTransition(run);
});

test('a candidate failing health under the real stage 0: its FAIL code is the reason and the old pf restores the hub', { skip: skipHub }, async t => {
  const run = await hubRun(t, { ...real, env: owner, nextHealthy: false, plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  const [upgrade, status] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'component-health-failed' }, run.diagnostics);
  assert.deepEqual(commands(run).slice(5), ['snapshot@v0.2.4', 'check@v0.2.5', 'migrate@v0.2.5', 'serve@v0.2.5',
    'restore@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4']);
  assert.equal(await readFile(join(run.hub, 'data/aihub.db'), 'utf8'), 'store\n');
  assert.equal(status.stdout.state, 'running');
  assert.match(run.diagnostics, /bootloader trial-rollback transition=\S+ reason=component-health-failed/);
  await noTransition(run);
});

test('a power loss during the trial rolls back at the next boot and the old release restores the hub', { skip: skipHub }, async t => {
  const run = await hubRun(t, { ...real, env: owner, plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'], background: true },
    { do: 'wait-log', text: 'mode=trial', ms: 60_000 }, { do: 'wait-log', text: 'serve', ms: 1 }, { do: 'sleep', ms: 1500 },
    { do: 'kill-all' }, { do: 'start' }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  const status = run.out.find(step => step.step === 'aihub status');
  assert.equal(status.stdout.state, 'running', run.diagnostics);
  assert.deepEqual([run.selection.current.version, run.selection.pending], ['0.3.0-dev.2', null]);
  assert.deepEqual([run.bootState.lastOutcome.outcome, run.bootState.lastOutcome.reason], ['rolled-back', 'trial-interrupted']);
  assert.deepEqual(JSON.parse(await readFile(join(run.hub, 'data/schema.json'), 'utf8')).versions, ['v0.3.0']);
  await noTransition(run);
});

test('online and offline revert through the real stage 0 bring back the previous release and its hub data', { skip: skipHub }, async t => {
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

test('first boot of the seedless stage 0 on a dev.22–25 volume: the downloaded candidate\'s stage 1 fosters the legacy release, takes it and commits', { skip: skipHub }, async t => {
  const seedPf = fixturePf('v0.3.0-dev.26');
  const run = await hubRun(t, { ...real, volume: { version: '0.3.0-dev.25', files: fixtureTree('old', fixturePf('v0.2.4')) },
    seed: { version: '0.3.0-dev.26', files: await releaseTree('new', seedPf) }, plan: [
      { do: 'start', until: 'bootloader trial-' }, { do: 'wait-log', text: 'bootloader trial-commit', ms: 60_000 }, { do: 'probe' }, { do: 'stop' },
    ] });
  assert.match(run.diagnostics, /bootloader legacy-adopted n=1[\s\S]*foster=1[\s\S]*launcher seed-accepted[\s\S]*bootloader trial-commit/);
  assert.equal(run.out.find(step => step.step === 'probe').station, 'new', run.diagnostics);
  assert.deepEqual([run.selection.current.version, run.selection.previous, run.selection.pending], ['0.3.0-dev.26', run.before, null]);
  assert.equal(run.bootState.lastOutcome.kind, 'seed');
  await noTransition(run);
});

// A `docker exec` on a Linux host runs as root (its Compose file starts the container as root). Run as root with
// PF_STATION_USER, bundle.mjs becomes that user first, so the pf it runs writes nothing as root; without it (the Mac)
// or for a root host user it stays as started. Ported from runtime.test.mjs: since M this is stage 0's (§I1.18).
test('run as root, bundle.mjs becomes PF_STATION_USER before anything else', {
  skip: (process.platform !== 'linux' || process.getuid?.() !== 0) && 'needs root on Linux',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'launcher-station-user-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await chmod(root, 0o755);
  const signer = channelKey();
  const files = { ...fixtureTree('seed'), ...await launcherFiles(),
    'bin/pf': ['#!/bin/sh\nprintf "%s:%s" "$(id -u)" "$(id -g)"\n: > "$PF_STATION_STATE/out/$1"\n', 0o100755] };
  const { bootstrap, state } = await makeImage(root, { seedFiles: files, seedVersion: '0.3.0-dev.26', stage0File: bootloader });
  const signed = await publish(root, signer, '0.3.0-dev.26', files);
  await writeFile(join(bootstrap, 'seed/.release.json'), `${JSON.stringify({ schema: 1, envelope: JSON.parse(signed.envelope) })}\n`);
  await writeFile(join(bootstrap, 'channel.json'), signer.channelJson(['https://dl.example.test']));
  // A volume whose current release is the seed (as the first boot leaves it), readable by the station user.
  const id = randomUUID();
  await writeFiles(join(state, 'components/releases', id), files);
  await writeFile(join(state, 'components/releases', id, '.release.json'), await readFile(join(bootstrap, 'seed/.release.json')));
  await writeFile(join(state, 'components/selection.json'), JSON.stringify({ current: { version: '0.3.0-dev.26', id }, previous: null, pending: null }));
  spawnSync('chmod', ['-R', 'a+rX', root]);
  await mkdir(join(state, 'out'), { mode: 0o777 });
  await chmod(join(state, 'out'), 0o777);
  const pf = (name, user) => spawnSync(process.execPath, [join(bootstrap, 'bundle.mjs'), 'run-pf', name], {
    encoding: 'utf8', env: { PATH: process.env.PATH, PF_STATION_STATE: state, ...(user && { PF_STATION_USER: user }) } });
  const owner = async name => { const info = await stat(join(state, 'out', name)); return `${info.uid}:${info.gid}`; };
  const dropped = pf('dropped', '1001:1002');
  assert.equal(dropped.stdout, '1001:1002', dropped.stderr);
  assert.equal(await owner('dropped'), '1001:1002');
  for (const [name, user] of [['mac', undefined], ['root-host', '0:0'], ['malformed', 'node']]) {
    const kept = pf(name, user);
    assert.equal(kept.stdout, '0:0', kept.stderr);
    assert.equal(await owner(name), '0:0');
  }
  assert.ok((await readdir(join(state, 'out'))).length === 4);
});
