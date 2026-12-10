// carries: apps/workstation/launcher/*.mjs with cmd/bootloader, internal/bootloader
// Two-stage integration (M-design §7.2): the real stage 0 (the Go bootloader, which takes the supervisor lock itself,
// PF_BOOT_TEST_SCALE=0.2) with the real stage 1 (this launcher inside every signed release), the fake pf / station,
// and a signed channel, in a private network and mount namespace (hub-run.mjs). The cases are split over four files
// that run at once: two-stage-switch, two-stage (revert and fallback), two-stage-revert-loss, two-stage-hub.
// This file: the seedless first boot (the channel's Bundle downloaded by stage 0, boot/CONTRACT.md 附录 B2), an upgrade
// committed through stage 0, signed fixture versions, a proxy-only channel, a candidate that cannot load, a candidate
// that fails health with the hub restored by the old release, a power loss mid-trial, and (as root) run-pf staying
// root whatever PF_STATION_USER says.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bootloader, channelKey, fixtureTree, launcherFiles, makeImage, publish, writeFiles } from './fixtures.mjs';
import { commands, hubRun, owner } from './hub-run.mjs';

const real = { stage0File: bootloader() };
const noTransition = run => assert.rejects(stat(join(run.state, 'components/transition.json')), { code: 'ENOENT' });

test('first boot downloads the signed channel Bundle and an upgrade commits through the real stage 0', async t => {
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

test('signed fixture versions: the real stages check and commit dev to rc without offering the reverse', { timeout: 90_000 }, async t => {
  const dev = '0.3.0-rc.4.dev.2', rc = '0.3.0-rc.4';
  const run = await hubRun(t, { ...real, env: owner, initialVersion: dev, nextVersion: rc, plan: [
    { do: 'start' }, { do: 'cli', args: ['check'] }, { do: 'cli', args: ['upgrade', rc] },
    { do: 'cli', args: ['upgrade', dev] }, { do: 'stop' },
  ] });
  const [check, upgrade, reverse] = run.out;
  assert.deepEqual([check.stdout.current, check.stdout.latest, check.stdout.upgradable], [dev, rc, true], run.diagnostics);
  assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: rc }, run.diagnostics);
  assert.deepEqual(reverse.stdout, { status: 'unchanged', version: rc, reason: 'version-not-newer' }, run.diagnostics);
  assert.equal(run.selection.current.version, rc);
  assert.match(run.diagnostics, /bootloader trial-commit/);
});

// boot/CONTRACT.md 附录 E: the channel is http://channel.invalid:<port>, which only the proxy resolves (driver.mjs
// FIXTURE_PROXY), so every request below reached it through HTTP_PROXY: stage 0's first boot, then stage 1's check and
// upgrade with the variable stage 0 passed on.
test('behind a proxy (附录 E): the first boot, check and an upgrade reach a channel only HTTP_PROXY reaches', async t => {
  const run = await hubRun(t, { ...real, env: { ...owner, FIXTURE_PROXY: '1' }, plan: [
    { do: 'start' }, { do: 'cli', args: ['check'] }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'probe' }, { do: 'stop' },
  ] });
  const [checked, upgrade, after] = run.out;
  assert.deepEqual([checked.stdout.current, checked.stdout.latest, checked.stdout.upgradable], ['0.3.0-dev.2', '0.3.0-dev.3', true], run.diagnostics);
  assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  assert.equal(after.station, 'new');
  assert.ok(run.proxied.every(entry => entry.method === 'GET' && /^http:\/\/channel\.invalid:\d+\/channels\/test\//.test(entry.target)),
    JSON.stringify(run.proxied));
  // stage 0's first boot: the manifest and five ZIPs; stage 1's own check in the background: the manifest and the ZIPs
  // of the components whose tree changed, pf, station and web (runtime and workflows, unchanged, are linked), each
  // once: `check` answers that check and the upgrade switches to what it installed. The new release checks once more.
  const names = run.proxied.map(entry => entry.target.split('/').pop());
  assert.equal(names[0], 'manifest.json', names.join());
  const manifests = names.filter(name => name === 'manifest.json').length;
  assert.ok(manifests >= 2 && manifests <= 3, names.join());
  const first = new Set(names.slice(1, names.indexOf('manifest.json', 1)));
  const upgradeBlobs = names.slice(names.indexOf('manifest.json', 1) + 1).filter(name => name !== 'manifest.json');
  assert.equal(first.size, 5, names.join());
  assert.ok(upgradeBlobs.length === 3 && upgradeBlobs.every(sha => !first.has(sha)), names.join());
});

test('a candidate whose stage 1 cannot load is rolled back by the real stage 0 and the snapshot is dropped', async t => {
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

test('a candidate failing health under the real stage 0: its FAIL code is the reason and the old pf restores the hub', async t => {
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

test('a power loss during the trial rolls back at the next boot and the old release restores the hub', async t => {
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

// A `docker exec` runs as root (both hosts start the container as root), and the host runs as root only: the
// bootloader stays root whatever PF_STATION_USER says, so the pf it runs writes root's files.
test('run as root, the bootloader stays root and runs pf as root', {
  skip: (process.platform !== 'linux' || process.getuid?.() !== 0) && 'needs root on Linux',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'launcher-station-user-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await chmod(root, 0o755);
  const signer = channelKey();
  const files = { ...fixtureTree('seed'), ...await launcherFiles(),
    'bin/pf': ['#!/bin/sh\nprintf "%s:%s" "$(id -u)" "$(id -g)"\n: > "$PF_STATION_STATE/out/$1"\n', 0o100755] };
  const { bootstrap, state } = await makeImage(root, { seedFiles: files, seedVersion: '0.3.0-dev.26', stage0File: bootloader() });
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
  const pf = (name, user) => spawnSync(join(bootstrap, 'bootloader'), ['run-pf', name], {
    encoding: 'utf8', env: { PATH: process.env.PATH, PF_STATION_STATE: state, ...(user && { PF_STATION_USER: user }) } });
  const owner = async name => { const info = await stat(join(state, 'out', name)); return `${info.uid}:${info.gid}`; };
  for (const [name, user] of [['unset', undefined], ['root-host', '0:0'], ['other', '1001:1002'], ['malformed', 'node']]) {
    const kept = pf(name, user);
    assert.equal(kept.stdout, '0:0', kept.stderr);
    assert.equal(await owner(name), '0:0');
  }
  assert.ok((await readdir(join(state, 'out'))).length === 4);
});
