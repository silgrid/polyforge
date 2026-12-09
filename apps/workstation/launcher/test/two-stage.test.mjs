// carries: apps/workstation/launcher/*.mjs with apps/workstation/boot/bootloader.mjs
// Two-stage integration (M-design §7.2): the real stage 0 (boot/bootloader.mjs as bundle.mjs, the supervisor lock held
// as boot-station.sh holds it, PF_BOOT_TEST_SCALE=0.2) with the real stage 1 (this launcher inside every signed
// release), the fake pf / station, and a signed channel, in a private network and mount namespace. Covers the seedless
// first boot (the channel's Bundle downloaded by stage 0, boot/CONTRACT.md 附录 B2), an upgrade committed through stage 0, a candidate that cannot load, a candidate that fails health
// with the hub restored by the old release, a power loss mid-trial, online and offline revert (restoring the snapshot
// of a store the older pf refuses, keeping one it accepts: 附录 C1), a fallback, a power loss at each step of a revert's
// hub restore, the channel's Bundle taken over a dev.22–25 volume as the candidate that fosters it (附录 B3), and (as
// root) run-pf staying root whatever PF_STATION_USER says.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bootloader, channelKey, fixturePf, fixtureTree, launcherFiles, makeImage, publish, releaseTree, writeFiles } from './fixtures.mjs';
import { fixturePf28, fixtureTree28 } from './fixtures-dev28.mjs';
import { commands, hubRun } from './hub-run.mjs';

const owner = { PF_STATION_AIHUB_DEFAULT: 'on', PF_STATION_OWNER_LOGIN: 'alice', PF_STATION_OWNER_NAME: 'Alice Example' };
const real = { stage0File: bootloader };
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
  // stage 0's first boot: the manifest and four ZIPs; stage 1: the manifest for check, the manifest for upgrade and the
  // ZIPs of the components whose tree changed: pf, station and web (A4: workflows, unchanged, is copied).
  const names = run.proxied.map(entry => entry.target.split('/').pop());
  assert.equal(names.filter(name => name === 'manifest.json').length, 3, names.join());
  const first = new Set(names.slice(1, names.indexOf('manifest.json', 1)));
  const upgradeBlobs = names.slice(names.lastIndexOf('manifest.json') + 1);
  assert.equal(first.size, 4, names.join());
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

// Power loss during a revert (AHREV §7, as boot/bootloader.powerloss.test.mjs cuts power around each write): dev.2's pf
// hangs at `point` (the fake pf writes <state>/hung), stage 0 and every process of the volume are SIGKILLed, and the next
// boot rolls the unfinished revert back to dev.3 (§I1.21 invariant 6). revertHub's writes are restore.json, pf restore's
// two renames and the removal of upgrade.json (none here: the upgrade committed); the judgement before them changes
// nothing. Afterwards the store is the one from before the revert, or (once restore.json was written) the snapshot that
// dev.3's start finished restoring from the journal (resumeRestore) and migrated again — with the replaced store whole in
// quarantine: never lost, never mixed. `again`: a second revert after the restart reaches the same conclusion.
const original = { changed: 'store\nmigrated v0.3.1\nwritten under dev.3\n', unchanged: 'store\nwritten under dev.3\n' };
async function revertPowerLoss(t, { point, offline = false, unchanged = false, again = false }) {
  const revert = { do: 'cli', args: ['revert', '--expect-current', '$current', '--to', '$previous'] };
  const run = await hubRun(t, { ...real, env: owner, ...(unchanged && { nextSchema: ['v0.3.0'] }), plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] },
    { do: 'write', path: 'aihub/data/aihub.db', value: 'written under dev.3\n', append: true },
    ...offline ? [{ do: 'stop' }] : [],
    { do: 'write', path: 'fixture.json', value: JSON.stringify({ hang: point }) },
    { ...revert, background: true }, { do: 'wait-file', path: 'hung', ms: 60_000 }, { do: 'read', path: 'hung' },
    { do: 'kill-all' }, { do: 'join' }, { do: 'write', path: 'fixture.json', value: '{}' },
    { do: 'start' }, { do: 'boot-state' }, { do: 'read', path: 'components/selection.json' },
    { do: 'cli', args: ['aihub', 'status'] }, { do: 'read', path: 'aihub/data/aihub.db' }, { do: 'read', path: 'aihub/restore.json' },
    ...again ? [revert, { do: 'read', path: 'aihub/data/aihub.db' }] : [], { do: 'stop' },
  ] });
  const step = name => run.out.filter(item => item.step === name);
  const [upgrade] = step('upgrade 0.3.0-dev.3');
  assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  assert.equal(step('read hung')[0].value, point, run.diagnostics);
  const [status] = step('aihub status');
  const [store, ...later] = step('read aihub/data/aihub.db');
  assert.equal(status.stdout.state, 'running', run.diagnostics);
  assert.equal(step('read aihub/restore.json')[0].value, null);
  await assert.rejects(stat(join(run.hub, 'data.restore')), { code: 'ENOENT' });
  // The unfinished revert was rolled back: dev.3 runs again, dev.2 is still its previous release.
  const { lastOutcome } = step('boot-state')[0].value;
  assert.deepEqual([lastOutcome.kind, lastOutcome.outcome], ['revert', 'rolled-back'], JSON.stringify(lastOutcome));
  const selection = JSON.parse(step('read components/selection.json')[0].value);
  assert.deepEqual([selection.current.version, selection.previous.version, selection.pending], ['0.3.0-dev.3', '0.3.0-dev.2', null]);
  return { run, status, store: store.value, later: later.map(item => item.value), reverts: step(revert.args.join(' ')) };
}

// The power loss came before any write: dev.3 runs on its own store, and a second revert decides as the first would have.
for (const unchanged of [true, false]) {
  test(`a power loss while the revert target judges the hub store leaves it as it was (${unchanged ? 'kept' : 'restored'} on the next revert)`, async t => {
    const { run, status, store, later, reverts } = await revertPowerLoss(t, { point: 'check', unchanged, again: true });
    assert.equal(store, unchanged ? original.unchanged : original.changed);
    assert.equal(status.stdout.quarantine, undefined);
    assert.deepEqual([run.bootState.lastOutcome.kind, run.bootState.lastOutcome.outcome], ['revert', 'reverted']);
    assert.deepEqual([reverts.at(-1).code, reverts.at(-1).stdout.status], [0, 'reverted'], JSON.stringify(reverts.at(-1)));
    assert.equal(later[0], unchanged ? original.unchanged : 'store\n');
    assert.equal(commands(run).filter(item => item.startsWith('restore')).length, unchanged ? 0 : 1);
  });
}

// The power loss came after restore.json: whichever rename it cut before, after or between, dev.3's start finishes that
// restore with its own pf (or, both renames done, only drops the journal), so the store is the snapshot, migrated again.
for (const [point, offline] of [['restore-staged', false], ['restore-between', false], ['restore-done', false], ['restore-between', true]]) {
  test(`a power loss at ${point} during an ${offline ? 'offline' : 'online'} revert ends with the snapshot restored and the store whole in quarantine`, async t => {
    const { run, status, store } = await revertPowerLoss(t, { point, offline });
    assert.equal(store, 'store\nmigrated v0.3.1\n');
    const [aside, ...more] = await readdir(join(run.hub, 'quarantine'));
    assert.deepEqual(more, []);
    assert.match(aside, /^\d{8}T\d{6}Z-before-\d{8}T\d{6}Z-0\.3\.0-dev\.2-to-0\.3\.0-dev\.3$/);
    assert.equal(await readFile(join(run.hub, 'quarantine', aside, 'aihub.db'), 'utf8'), original.changed);
    assert.deepEqual(JSON.parse(await readFile(join(run.hub, 'quarantine', aside, 'schema.json'), 'utf8')).versions, ['v0.3.0', 'v0.3.1']);
    assert.deepEqual(status.stdout.quarantine.map(item => item.name), [aside]);
    // The restore ran once more from its journal unless both renames were done.
    assert.deepEqual(commands(run).filter(item => item.startsWith('restore')),
      point === 'restore-done' ? ['restore@v0.2.4'] : ['restore@v0.2.4', 'restore@v0.2.5']);
    if (point !== 'restore-done') assert.match(run.diagnostics, /launcher aihub-restore-resumed/);
  });
}

// ---- G5 (polyforge#286 dev.29, plan-arch §5): a dev.28 release (fixtures-dev28.mjs: the Go-era pf and its daemon, the
// station from station/src.ts, the dev.28 stage 1 byte for byte) and the dev.29 release this launcher ships, through
// the real stage 0. dev.28's stage 1 stages, quiesces (a settled pause is idle) and snapshots; dev.29's starts the
// station with its engine on the same data dir, Host file and socket; a failed trial, an online revert (dev.29's stage
// 1 → dev.28's) and an offline one (dev.28's settle.mjs) leave the hub data as AHREV says (附录 C1). ----

test('G5: a paused dev.28 host upgrades to dev.29 through the real stage 0 and the TS station resumes the paused record', async t => {
  const paused = [{ id: 'wi-1', status: 'paused', pause_settled: true }];
  const run = await hubRun(t, { ...real, from28: true, env: owner, plan: [
    { do: 'start' }, { do: 'write', path: 'polyforge-data/fixture-jobs.json', value: JSON.stringify(paused) },
    { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'probe' }, { do: 'procs' }, { do: 'engine', path: '/status' },
    { do: 'read', path: 'polyforge-data/station-launch.json' },
    { do: 'engine', path: '/jobs/wi-1/resume-paused', body: {} }, { do: 'engine', path: '/status' },
    { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  const [upgrade, probe, procs, before, launch, , after, hub, stopped] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  // dev.28's stage 1 let the settled pause through its idle gate and drained its daemon before the switch.
  assert.deepEqual(run.entries.filter(entry => entry.from === 'daemon'), [{ from: 'daemon', path: '/ops/drain', body: { upgrade: true, force: false } }]);
  // dev.29: the station alone (no `pf supervise` daemon), on the data dir, Host file and socket dev.28's daemon used.
  assert.equal(probe.station, 'new');
  assert.deepEqual(Object.keys(procs.seen).sort(), ['hub', 'stage1', 'station'], JSON.stringify(procs.seen));
  const { argv, socket } = JSON.parse(launch.value);
  assert.deepEqual([argv.slice(0, 4), socket], [['--config', join(run.state, 'polyforge-config/polyforge/cli.toml'), '--data-dir',
    join(run.state, 'polyforge-data')], join(run.state, 'polyforge-data/daemon.sock')]);
  // The engine found dev.28's paused record and `pf resume` (resume-paused) runs it on under the TS station.
  assert.deepEqual([before.answer.data.version, before.answer.data.jobs], ['v0.2.5', paused]);
  assert.deepEqual(after.answer.data.jobs, [{ id: 'wi-1', status: 'running', resumed_by: 'new' }]);
  // The hub: dev.28's pf issued the identity and snapshotted; dev.29's AIHub (through its pf) checked, migrated, serves.
  assert.deepEqual(commands(run), ['init@v0.2.4', 'serve@v0.2.4', 'config@v0.2.4', 'config@v0.2.4', 'rotate@v0.2.4',
    'snapshot@v0.2.4', 'check@v0.2.5', 'migrate@v0.2.5', 'serve@v0.2.5']);
  assert.equal(hub.stdout.state, 'running');
  assert.equal(await readFile(join(run.hub, 'data/aihub.db'), 'utf8'), 'store\nmigrated v0.3.1\n');
  assert.deepEqual([stopped.exit, stopped.left], [0, 0]);
  assert.deepEqual([run.selection.current.version, run.selection.previous.version], ['0.3.0-dev.3', '0.3.0-dev.2']);
  await noTransition(run);
});

test('G5: a dev.29 candidate failing its trial rolls back to dev.28 through the real stage 0, whose pf restores the hub', async t => {
  const run = await hubRun(t, { ...real, from28: true, env: owner, nextHealthy: false, plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'probe' }, { do: 'stop' },
  ] });
  const [upgrade, status, probe] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'component-health-failed' }, run.diagnostics);
  assert.deepEqual(commands(run).slice(5), ['snapshot@v0.2.4', 'check@v0.2.5', 'migrate@v0.2.5', 'serve@v0.2.5',
    'restore@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4']);
  assert.equal(await readFile(join(run.hub, 'data/aihub.db'), 'utf8'), 'store\n');
  assert.deepEqual([status.stdout.state, probe.station], ['running', 'old']);
  assert.match(run.diagnostics, /bootloader trial-rollback transition=\S+ reason=component-health-failed/);
  assert.deepEqual([run.selection.current.version, run.selection.pending], ['0.3.0-dev.2', null]);
  await noTransition(run);
});

// keep: dev.29 changes no hub schema (plan-arch §4.1: no deploy/sql of its own), dev.28's pf accepts the store and both
// reverts keep what dev.29 wrote. restore: a newer schema (as a later Bundle may bring) is restored from the snapshot.
for (const [kind, nextSchema] of [['keep', ['v0.3.0']], ['restore', ['v0.3.0', 'v0.3.1']]]) {
  test(`G5: online and offline revert from dev.29 to dev.28 through the real stage 0 (${kind} the hub data)`, async t => {
    const run = await hubRun(t, { ...real, from28: true, env: owner, nextSchema, plan: [
      { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] },
      { do: 'write', path: 'aihub/data/aihub.db', value: 'written under dev.3\n', append: true },
      { do: 'cli', args: ['revert', '--expect-current', '$current', '--to', '$previous'] }, { do: 'probe' },
      { do: 'read', path: 'aihub/data/aihub.db' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] },
      { do: 'write', path: 'aihub/data/aihub.db', value: 'written under dev.3 again\n', append: true }, { do: 'stop' },
      { do: 'cli', args: ['revert', '--expect-current', '$current', '--to', '$previous'] },
      { do: 'cli', args: ['status'] }, { do: 'read', path: 'aihub/data/aihub.db' },
    ] });
    const [first, online, probe, afterOnline, second, , offline, status, afterOffline] = run.out;
    assert.deepEqual(first.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
    assert.deepEqual([online.code, online.stdout.status, online.stdout.mode, online.stdout.current.version], [0, 'reverted', 'online', '0.3.0-dev.2'],
      JSON.stringify(online));
    // dev.29's stage 1 quiesced its engine (drain on the station's pf socket) before handing over to dev.28's.
    assert.equal(run.entries.filter(entry => entry.engine === '/ops/drain').length, 1);
    assert.equal(probe.station, 'old');
    assert.deepEqual(second.stdout, { status: 'upgraded', version: '0.3.0-dev.3' });
    assert.deepEqual([offline.code, offline.stdout.status, offline.stdout.mode, offline.stdout.current.version], [0, 'reverted', 'offline', '0.3.0-dev.2'],
      JSON.stringify(offline));
    assert.deepEqual([status.stdout.selection.current.version, status.stdout.selection.previous], ['0.3.0-dev.2', null]);
    if (kind === 'keep') {
      assert.equal(afterOnline.value, 'store\nwritten under dev.3\n');
      assert.equal(afterOffline.value, 'store\nwritten under dev.3\nwritten under dev.3 again\n');
      assert.match(run.diagnostics, /launcher aihub-kept/);
      await assert.rejects(stat(join(run.hub, 'quarantine')), { code: 'ENOENT' });
      assert.equal(commands(run).filter(item => item.startsWith('restore')).length, 0);
    } else {
      assert.equal(afterOnline.value, 'store\n');
      assert.equal(afterOffline.value, 'store\n');
      assert.deepEqual(commands(run).filter(item => item.startsWith('restore')), ['restore@v0.2.4', 'restore@v0.2.4']);
      assert.equal((await readdir(join(run.hub, 'quarantine'))).length, 2);
    }
    await noTransition(run);
  });
}

test('first boot of the seedless stage 0 on a dev.22–25 volume: the downloaded candidate\'s stage 1 fosters the legacy release, takes it and commits', async t => {
  const seedPf = fixturePf('v0.3.0-dev.26');
  const run = await hubRun(t, { ...real, volume: { version: '0.3.0-dev.25', files: fixtureTree28('old', fixturePf28('v0.2.4')) },
    seed: { version: '0.3.0-dev.26', files: await releaseTree('new', seedPf) }, plan: [
      { do: 'start', until: 'bootloader trial-' }, { do: 'wait-log', text: 'bootloader trial-commit', ms: 60_000 }, { do: 'probe' }, { do: 'stop' },
    ] });
  assert.match(run.diagnostics, /bootloader legacy-adopted n=1[\s\S]*foster=1[\s\S]*launcher seed-accepted[\s\S]*bootloader trial-commit/);
  assert.equal(run.out.find(step => step.step === 'probe').station, 'new', run.diagnostics);
  assert.deepEqual([run.selection.current.version, run.selection.previous, run.selection.pending], ['0.3.0-dev.26', run.before, null]);
  assert.equal(run.bootState.lastOutcome.kind, 'seed');
  await noTransition(run);
});

// A `docker exec` runs as root (both hosts start the container as root), and the host runs as root only: bundle.mjs
// stays root whatever PF_STATION_USER says (no drop to another user any more), so the pf it runs writes root's files.
test('run as root, bundle.mjs stays root and runs pf as root', {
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
  for (const [name, user] of [['unset', undefined], ['root-host', '0:0'], ['other', '1001:1002'], ['malformed', 'node']]) {
    const kept = pf(name, user);
    assert.equal(kept.stdout, '0:0', kept.stderr);
    assert.equal(await owner(name), '0:0');
  }
  assert.ok((await readdir(join(state, 'out'))).length === 4);
});

// ---- polyforge#286 dev.31 (AIHUBREC, OD-AR §7): power loss — stage 0 and every process of the volume SIGKILLed — during
// the built-in AIHub's new steps, through the real stage 0. A restore asked from 设置 (restore.json written first: the
// next start finishes it), a delete's init (an empty store for the same administrator), a 401 reissue's init (its key
// lost: the next probe reissues again), the check after an unclean stop; and what a kill left of a delete's renames or a
// purge's trash, finished before anything else. Each ends with the data whole: the snapshot's or the store's, the store
// it replaced whole in quarantine, no journal, staged copy or `.partial` left. ----

const restoreName = '20261202T000000Z-enable-0.3.0-dev.2';
const snapshotFiles = schema => [['aihub.db', 'snapshot store\n'], ['schema.json', JSON.stringify({ versions: schema })], ['user', 'usr_fixture1\n'],
  ['manifest.json', JSON.stringify({ schema })]].map(([name, value]) => ({ do: 'write', path: `aihub/snapshots/${restoreName}/${name}`, value }));
const leftovers = async run => {
  for (const path of ['aihub/restore.json', 'aihub/data.restore', 'aihub/trash']) {
    await stat(join(run.state, path)).then(info => assert.ok(info.isDirectory() && path.endsWith('trash'), path), error => assert.equal(error.code, 'ENOENT'));
  }
  assert.deepEqual((await readdir(join(run.hub, 'quarantine')).catch(() => [])).filter(name => name.endsWith('.partial')), []);
};

for (const point of ['restore-precheck', 'restore-staged', 'restore-between', 'restore-done']) {
  test(`a power loss at ${point} of a restore from 设置 ends with the snapshot restored and the store whole in quarantine`, async t => {
    const run = await hubRun(t, { ...real, env: owner, plan: [
      { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, ...snapshotFiles(['v0.3.0']),
      { do: 'write', path: 'aihub/data/aihub.db', value: 'written later\n', append: true },
      { do: 'write', path: 'fixture.json', value: JSON.stringify({ hang: point }) },
      { do: 'cli', args: ['aihub', 'restore', restoreName], background: true }, { do: 'wait-file', path: 'hung', ms: 30_000 },
      { do: 'kill-all' }, { do: 'join' }, { do: 'write', path: 'fixture.json', value: '{}' },
      { do: 'start' }, { do: 'until', state: 'running', ms: 15_000 }, { do: 'read', path: 'aihub/data/aihub.db' }, { do: 'stop' },
    ] });
    const status = run.out.find(item => item.step === 'until running' && item.status?.quarantine);
    assert.ok(status, run.diagnostics);
    assert.equal(run.out.find(item => item.step === 'read aihub/data/aihub.db').value, 'snapshot store\n');
    const [aside, ...more] = await readdir(join(run.hub, 'quarantine'));
    assert.deepEqual(more, []);
    assert.match(aside, new RegExp(`^\\d{8}T\\d{6}Z-before-${restoreName.replaceAll('.', '\\.')}$`));
    assert.equal(await readFile(join(run.hub, 'quarantine', aside, 'aihub.db'), 'utf8'), 'store\nwritten later\n');
    assert.deepEqual(status.status.quarantine.map(item => item.name), [aside]);
    await leftovers(run);
    // Finished from its journal at the next start unless both renames were done; the same aside both times.
    const restores = run.pf.filter(item => item.restore);
    assert.deepEqual(restores.map(item => item.aside), point === 'restore-done' ? [aside] : [aside, aside]);
  });
}

test('a power loss in a delete\'s init ends with the data in quarantine and an empty store for the same administrator', async t => {
  const run = await hubRun(t, { ...real, env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, ...snapshotFiles(['v0.3.0']),
    { do: 'write', path: 'fixture.json', value: JSON.stringify({ hang: 'init-committed' }) },
    { do: 'cli', args: ['aihub', 'delete'], background: true }, { do: 'wait-file', path: 'hung', ms: 30_000 },
    { do: 'kill-all' }, { do: 'join' }, { do: 'write', path: 'fixture.json', value: '{}' },
    { do: 'start' }, { do: 'until', state: 'running', ms: 15_000 }, { do: 'read', path: 'aihub/data/aihub.db' },
    { do: 'read', path: 'aihub/data/user' }, { do: 'stop' },
  ] });
  const [entry, ...more] = await readdir(join(run.hub, 'quarantine'));
  assert.deepEqual(more, [], run.diagnostics);
  assert.match(entry, /^\d{8}T\d{6}Z-deleted$/);
  assert.deepEqual((await readdir(join(run.hub, 'quarantine', entry))).sort(), ['data', 'snapshots']);
  assert.equal(await readFile(join(run.hub, 'quarantine', entry, 'data/aihub.db'), 'utf8'), 'store\n');
  assert.equal(run.out.find(item => item.step === 'read aihub/data/aihub.db').value, 'store\n');
  assert.equal(run.out.find(item => item.step === 'read aihub/data/user').value, 'usr_fixture1\n');
  await assert.rejects(stat(join(run.hub, 'snapshots')), { code: 'ENOENT' });
  await leftovers(run);
  // Every init after the first kept the administrator's id.
  assert.deepEqual(run.pf.filter(item => item.init).slice(1).map(item => item.init.filter(arg => arg.startsWith('--user-id'))),
    [['--user-id=usr_fixture1']]);
});

test('a power loss in a 401 reissue\'s init: the next start probes again, reissues and binds', async t => {
  const garbage = 'server = "http://localhost:8420"\nuser_id = "usr_fixture1"\napi_key = "not-the-key"\n';
  const run = await hubRun(t, { ...real, env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, { do: 'stop' },
    { do: 'write', path: 'polyforge-config/polyforge/cli.toml', value: garbage },
    { do: 'write', path: 'fixture.json', value: JSON.stringify({ hang: 'init-committed' }) },
    { do: 'start' }, { do: 'wait-file', path: 'hung', ms: 30_000 }, { do: 'kill-all' },
    { do: 'write', path: 'fixture.json', value: '{}' },
    { do: 'start' }, { do: 'sleep', ms: 15_000 }, { do: 'until', state: 'running', ms: 15_000 },
    { do: 'read', path: 'polyforge-config/polyforge/cli.toml' }, { do: 'stop' },
  ] });
  assert.match(run.out.find(item => item.step === 'read polyforge-config/polyforge/cli.toml').value, /^api_key = "fixture-issued-key-0123456789"$/m);
  assert.equal(run.pf.filter(item => item.probe === 'rejected').length, 2);
  assert.match(await readFile(join(run.hub, 'aihub.log'), 'utf8'), /reissue 1\/3[\s\S]*reissue 1\/3/);
});

test('a power loss during the check after an unclean stop: the next start checks again before it serves', async t => {
  const run = await hubRun(t, { ...real, env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 },
    { do: 'write', path: 'fixture.json', value: JSON.stringify({ hang: 'quick-check' }) },
    { do: 'kill-hub' }, { do: 'wait-file', path: 'hung', ms: 30_000 }, { do: 'kill-all' },
    { do: 'write', path: 'fixture.json', value: '{}' },
    { do: 'start' }, { do: 'until', state: 'running', ms: 15_000 }, { do: 'read', path: 'aihub/data/aihub.db' }, { do: 'stop' },
  ] });
  assert.equal(run.out.find(item => item.step === 'read aihub/data/aihub.db').value, 'store\n', run.diagnostics);
  const after = commands(run).slice(commands(run).indexOf('rotate@v0.2.4') + 1);
  assert.deepEqual(after, ['quickcheck@v0.2.4', 'quickcheck@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4']);
  assert.match(run.diagnostics, /launcher aihub-check-ok/);
});

test('what a kill left of a delete\'s renames and a purge\'s trash is finished before the hub starts', async t => {
  const partial = '20261205T010203Z-deleted.partial';
  const run = await hubRun(t, { ...real, env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, { do: 'stop' },
    { do: 'write', path: `aihub/quarantine/${partial}/upgrade.json`, value: '{}' },
    { do: 'write', path: 'aihub/trash/20261201T000000Z-before-x-0011aabb/git/x.git/objects/ab/cd', value: 'object' },
    { do: 'start' }, { do: 'until', state: 'running', ms: 15_000 }, { do: 'sleep', ms: 500 }, { do: 'stop' },
  ] });
  // The partial delete moved the store too (it held it when the kill came): published whole, then an empty store.
  const entry = '20261205T010203Z-deleted';
  assert.deepEqual((await readdir(join(run.hub, 'quarantine', entry))).sort(), ['data', 'upgrade.json'], run.diagnostics);
  assert.deepEqual(await readdir(join(run.hub, 'trash')), []);
  assert.match(run.diagnostics, /launcher aihub-delete-resumed/);
  assert.equal(await readFile(join(run.hub, 'data/aihub.db'), 'utf8'), 'store\n');
  await leftovers(run);
});

// OD-AR §3: after a dev.31 delete the host goes back to dev.30 (offline revert; dev.30's stage 1 is
// fixtures/dev30-launcher). A store dev.30's pf reads (no schema change) keeps the deleted data in quarantine, which
// dev.30 lists, and dev.30 binds the key the delete issued; a store of a newer schema is refused at dev.30's start
// (aihub-schema-newer: closed, with its signal), the deleted data still in quarantine.
for (const changed of [false, true]) {
  test(`a dev.31 delete then an offline revert to dev.30: ${changed ? 'a newer schema is refused at dev.30\'s start' : 'dev.30 binds the delete\'s key'}`,
    async t => {
      const run = await hubRun(t, { ...real, env: owner, from30: true, ...(changed ? {} : { nextSchema: ['v0.3.0'] }), plan: [
        { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] },
        { do: 'cli', args: ['aihub', 'stop'] }, { do: 'cli', args: ['aihub', 'delete'] }, { do: 'read', path: 'aihub/.issue/key' }, { do: 'stop' },
        { do: 'cli', args: ['revert', '--expect-current', '$current', '--to', '$previous'] },
        { do: 'start' }, { do: 'cli', args: ['aihub', 'start'] }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
      ] });
      const step = name => run.out.filter(item => item.step === name);
      assert.deepEqual(step('upgrade 0.3.0-dev.3')[0].stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
      const deleted = step('aihub delete')[0];
      assert.match(deleted.stdout.aside, /^\d{8}T\d{6}Z-deleted$/);
      assert.equal(step('read aihub/.issue/key')[0].value, 'fixture-issued-key-0123456789\n');
      const revert = step('revert --expect-current $current --to $previous')[0];
      assert.deepEqual([revert.code, revert.stdout.status, revert.stdout.mode], [0, 'reverted', 'offline'], JSON.stringify(revert));
      assert.equal(run.selection.current.version, '0.3.0-dev.2');
      const [started, status] = [step('aihub start')[0], step('aihub status')[0]];
      // dev.30 lists the delete's quarantine entry as any other; the deleted data is whole there.
      assert.deepEqual(status.stdout.quarantine.map(item => item.name), [deleted.stdout.aside]);
      assert.equal(await readFile(join(run.hub, 'quarantine', deleted.stdout.aside, 'data/aihub.db'), 'utf8'),
        changed ? 'store\nmigrated v0.3.1\n' : 'store\n');
      if (changed) {
        assert.deepEqual([started.code, started.stderr.at(-1)], [1, 'aihub-schema-newer']);
        assert.deepEqual([status.stdout.state, status.stdout.reason], ['failed', 'aihub-schema-newer']);
        return;
      }
      assert.deepEqual([started.code, started.stdout.state, started.stdout.admin.userId], [0, 'running', 'usr_fixture1'], JSON.stringify(started));
      await assert.rejects(stat(join(run.hub, '.issue')), { code: 'ENOENT' });
      // Bound twice: at dev.30's first boot, and the key the dev.31 delete issued by dev.30's start.
      assert.equal((await readFile(join(run.hub, 'aihub.log'), 'utf8')).match(/hub-key: bound usr_fixture1 \(api_key applied\)/g).length, 2);
    });
}
