// carries: apps/workstation/launcher/supervise.mjs
// The resident stage 1 end to end: a temporary image whose stage 0 is the stand-in (test/stage0.mjs),
// releases that carry this launcher, the fake pf / AIHub / station / tailscaled (one station with its engine, CONTRACT
// 附录 D), a signed channel, all inside a private network and mount namespace (test/driver.mjs, hub-run.mjs). Stage 1
// records a switch and exits 75; the stand-in runs the trial and starts the old release in rollback mode on failure.
// This file: a restore killed between its renames, the station's launch and the two-stage obligations.
import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { commands, hubRun, owner } from './hub-run.mjs';

const restoreName = '20261202T000000Z-enable-0.3.0-dev.2';
const snapshotFiles = [['aihub.db', 'snapshot store\n'], ['schema.json', JSON.stringify({ versions: ['v0.3.0'] })], ['manifest.json', '{}']]
  .map(([name, value]) => ({ do: 'write', path: `aihub/snapshots/${restoreName}/${name}`, value }));

test('a restore killed between its renames is finished from its journal at the next start', async t => {
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, ...snapshotFiles,
    { do: 'write', path: 'fixture.json', value: '{"restore":"interrupt"}' },
    { do: 'cli', args: ['aihub', 'restore', restoreName] }, { do: 'read', path: 'aihub/restore.json' },
    { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
    { do: 'write', path: 'fixture.json', value: '{}' }, { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 },
    { do: 'read', path: 'aihub/data/aihub.db' }, { do: 'read', path: 'aihub/restore.json' }, { do: 'stop' },
  ] });
  const [, killed, journal, held, , healed, store, after] = run.out;
  assert.deepEqual([killed.code, killed.stderr.at(-1)], [1, 'aihub-restore-required'], run.diagnostics);
  assert.deepEqual(Object.keys(JSON.parse(journal.value)).sort(), ['aside', 'phase', 'snapshot', 'startedAt']);
  assert.equal(JSON.parse(journal.value).snapshot, restoreName);
  assert.deepEqual([held.stdout.state, held.stdout.reason], ['failed', 'aihub-restore-required']);
  assert.equal(healed.status.state, 'running');
  assert.equal(store.value, 'snapshot store\n');
  assert.equal(after.value, null);
  assert.match(run.diagnostics, /launcher aihub-restore-resumed/);
  // The same restore twice (killed, then finished), and never an init on the missing store.
  assert.deepEqual(run.pf.filter(entry => entry.restore).map(entry => [entry.restore, entry.aside]),
    [[restoreName, JSON.parse(journal.value).aside], [restoreName, JSON.parse(journal.value).aside]]);
  assert.equal(commands(run).filter(item => item.startsWith('init')).length, 1);
});

test('a store missing beside a staged one without a journal holds the hub at aihub-restore-required', async t => {
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 }, { do: 'stop' },
    { do: 'rename', from: 'aihub/data', to: 'aihub/data.restore' },
    { do: 'start' }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'cli', args: ['aihub', 'start'] }, { do: 'stop' },
  ] });
  const [, , status, start] = run.out;
  assert.deepEqual([status.stdout.state, status.stdout.reason], ['failed', 'aihub-restore-required'], run.diagnostics);
  assert.deepEqual([start.code, start.stderr.at(-1)], [1, 'aihub-restore-required']);
  // The first start's init only: no store was created over the staged one.
  assert.deepEqual(commands(run).filter(item => item.startsWith('init')), ['init@v0.2.4']);
  await assert.rejects(stat(join(run.hub, 'data')), { code: 'ENOENT' });
});

// CONTRACT 附录 D4: one station process with the engine inside, started with the launch flags `pf supervise` gave the
// daemon, on the pf socket pfEnv names; no `pf supervise`. Its own PATH starts with the release's bin/ and carries no
// mise shims (service/mise-shims.ts: the station keeps the image's PATH; the engine gives the step agents mise's
// environment itself); PF_STATION_LAUNCHER passes, no PF_BOOT_* does. Its umask is 022 though stage 0 gave 077 (stage0.mjs).
test('the station starts alone with the engine\'s launch flags, PF_STATION_LAUNCHER, the image\'s PATH, umask 022 and no PF_BOOT_*', async t => {
  const run = await hubRun(t, { env: { MISE_DATA_DIR: '/opt/mise-test/data' }, plan: [
    { do: 'start' }, { do: 'read', path: 'polyforge-data/station-launch.json' }, { do: 'stop' },
  ] });
  const launch = JSON.parse(run.out[0].value);
  const release = join(run.state, 'components/releases', run.selection.current.id);
  const { path, ...rest } = launch;
  assert.deepEqual(rest, { argv: ['--config', join(run.state, 'polyforge-config/polyforge/cli.toml'), '--data-dir', join(run.state, 'polyforge-data'),
    '--workflows-dir', join(release, 'workflows')], cwd: join(release, 'station'), umask: '0022', launcher: 'm1', boot: [],
  socket: join(run.state, 'polyforge-data/daemon.sock'), password: true }, run.diagnostics);
  assert.equal(path.split(':')[0], join(release, 'bin'));
  assert.equal(path.split(':').includes('/opt/mise-test/data/shims'), false, path);
  assert.equal(run.pf.some(entry => entry.supervise), false);
});

// ---- Two-stage obligations (CONTRACT §I1.22) through the stage 0 stand-in ----

test('stage 1 talks on fd 3 at once and at least every 5 s, and keeps fd 3 and PF_BOOT_* from its components', async t => {
  const run = await hubRun(t, { env: owner, plan: [{ do: 'start' }, { do: 'sleep', ms: 6000 }, { do: 'procs' }, { do: 'stop' }] });
  const first = /stage0 first-line id=\S+ ms=(\d+)/.exec(run.diagnostics);
  assert.ok(first && Number(first[1]) < 10_000, run.diagnostics);
  // The heartbeat runs every 2 s; the contract allows 5 s.
  const gaps = [...run.diagnostics.matchAll(/stage0 exit id=\S+ code=\S+ signal=\S+ gap=(\d+)/g)].map(match => Number(match[1]));
  assert.ok(gaps.length === 1 && gaps[0] > 0 && gaps[0] <= 5000, run.diagnostics);
  const { seen } = run.out[0];
  // Three components: no daemon process beside the station (附录 D4).
  assert.deepEqual(Object.keys(seen).sort(), ['hub', 'stage1', 'station'], JSON.stringify(seen));
  // Stage 1's fd 3 is stage 0's socketpair; no component holds that socket, nor any PF_BOOT_* variable.
  assert.match(seen.stage1.fd3, /^socket:\[\d+\]$/);
  assert.ok(seen.stage1.boot > 0);
  for (const kind of ['station', 'hub']) {
    assert.notEqual(seen[kind].fd3, seen.stage1.fd3, kind);
    assert.equal(seen[kind].boot, 0, kind);
  }
  assert.equal(seen.station.launcher, 'm1');
});

test('check and upgrade refuse a Bundle that needs a newer base image (requires.base > level), whatever its components', async t => {
  const run = await hubRun(t, { nextMutate: payload => { payload.requires.base = 6; payload.components.push({ name: 'later' }); }, plan: [
    { do: 'start' }, { do: 'cli', args: ['check'] }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'stop' },
  ] });
  const [checked, upgrade] = run.out;
  assert.deepEqual(checked.stdout, { current: '0.3.0-dev.2', latest: '0.3.0-dev.3', upgradable: false, blocked: 'base-required',
    requiredBase: 6, baseLevel: 5 }, run.diagnostics);
  assert.deepEqual(upgrade.stdout, { status: 'unchanged', version: '0.3.0-dev.2', reason: 'base-required' });
  assert.equal(run.selection.current.version, '0.3.0-dev.2');
  assert.deepEqual(await readdir(join(run.state, 'components/releases')), [run.selection.current.id]);
});

test('a dev choice applies only while the station confirms the official AIHub login; otherwise the image\'s channel holds', async t => {
  const plan = eligible => [{ do: 'start' }, { do: 'write', path: 'components/update-channel', value: 'dev\n' },
    { do: 'write', path: 'fixture.json', value: JSON.stringify({ devEligible: eligible }) },
    { do: 'cli', args: ['check'] }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'stop' }];
  // The channel offers a release signed for dev: it fits /channels/dev, and is refused under the image's test channel.
  const dev = payload => { payload.channel = 'dev'; };
  const yes = await hubRun(t, { env: owner, nextMutate: dev, plan: plan(true) });
  assert.deepEqual([yes.out[0].stdout.latest, yes.out[0].stdout.upgradable], ['0.3.0-dev.3', true], yes.diagnostics);
  assert.deepEqual(yes.out[1].stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, yes.diagnostics);
  const asked = run => run.entries.filter(entry => entry.path === '/api/host/dev-channel-eligibility');
  assert.ok(asked(yes).length >= 2 && asked(yes).every(entry => entry.signedIn), JSON.stringify(asked(yes)));
  assert.equal(yes.entries.filter(entry => entry.path === '/api/web-auth' && entry.method === 'DELETE').length, asked(yes).length);

  const no = await hubRun(t, { env: owner, nextMutate: dev, plan: plan(false) });
  assert.equal(no.out[0].stderr.at(-1), 'manifest-invalid', no.diagnostics);
  assert.deepEqual(no.out[1].stdout, { status: 'unchanged', version: '0.3.0-dev.2', reason: 'manifest-invalid' }, no.diagnostics);
  assert.equal(no.selection.current.version, '0.3.0-dev.2');
});

test('a candidate whose stage 1 cannot even load is rolled back, and the old release drops the untouched snapshot', async t => {
  const run = await hubRun(t, { env: owner, nextLauncher: 'export const broken = ;\n', plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  const [upgrade, status] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'trial-exit' }, run.diagnostics);
  assert.deepEqual(commands(run).slice(5), ['snapshot@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4']);
  assert.match(run.diagnostics, /launcher aihub-snapshot-discarded/);
  assert.equal(status.stdout.state, 'running');
  assert.equal(await readFile(join(run.hub, 'data/aihub.db'), 'utf8'), 'store\n');
  assert.deepEqual([run.selection.current.version, run.selection.pending], ['0.3.0-dev.2', null]);
  await assert.rejects(stat(join(run.state, 'components/transition.json')), { code: 'ENOENT' });
});

test('an online revert switches back to the previous release, whose pf refuses the newer store and restores the hub snapshot first', async t => {
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] },
    { do: 'write', path: 'aihub/data/aihub.db', value: 'data written under dev.3\n', append: true },
    { do: 'cli', args: ['revert', '--expect-current', '$previous', '--to', '$current'] },
    { do: 'cli', args: ['revert', '--expect-current', '$current', '--to', '$previous'] },
    { do: 'cli', args: ['aihub', 'status'] }, { do: 'cli', args: ['launcher-status'] }, { do: 'stop' },
  ] });
  const [upgrade, mismatch, reverted, status, launcher] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  assert.deepEqual([mismatch.code, mismatch.stdout.status, mismatch.stdout.reason], [3, 'refused', 'revert-expect-mismatch']);
  assert.deepEqual([reverted.code, reverted.stdout.status, reverted.stdout.mode, reverted.stdout.reason, reverted.stdout.current.version],
    [0, 'reverted', 'online', null, '0.3.0-dev.2']);
  assert.deepEqual([run.selection.current.version, run.selection.previous, run.selection.pending], ['0.3.0-dev.2', null, null]);
  // dev.2's own pf judged the store first (v0.3.1 is newer than it knows), then restored the store from before the
  // upgrade; what dev.3 wrote waits in quarantine, and aihub status lists it.
  assert.deepEqual(commands(run).slice(-4), ['check@v0.2.4', 'restore@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4']);
  assert.match(run.diagnostics, /launcher aihub-reverted/);
  assert.equal(await readFile(join(run.hub, 'data/aihub.db'), 'utf8'), 'store\n');
  const [aside] = (await readdir(join(run.hub, 'quarantine'))).filter(name => name.includes('-before-'));
  assert.match(await readFile(join(run.hub, 'quarantine', aside, 'aihub.db'), 'utf8'), /data written under dev\.3/);
  assert.equal(status.stdout.state, 'running');
  assert.deepEqual(status.stdout.quarantine, [{ name: aside, createdAt: status.stdout.quarantine[0].createdAt }]);
  assert.match(status.stdout.quarantine[0].createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.deepEqual([launcher.stdout.release.version, launcher.stdout.mode], ['0.3.0-dev.2', 'revert']);
  assert.equal(run.bootState.lastOutcome.outcome, 'reverted');
  await assert.rejects(stat(join(run.state, 'components/transition.json')), { code: 'ENOENT' });
});

// AHREV (CONTRACT 附录 C1): without the upgrade's snapshot the revert no longer refuses up front. It quiesces and stops
// the components as any switch, then asks the target's own pf about the store: accepted, the switch goes on and the
// target keeps the data; refused as newer, this release starts its components again and refuses revert-no-snapshot.
test('an online revert without the upgrade snapshot keeps the data the previous release\'s pf accepts', async t => {
  const run = await hubRun(t, { env: owner, nextSchema: ['v0.3.0'], plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] },
    { do: 'write', path: 'aihub/data/aihub.db', value: 'data written under dev.3\n', append: true },
    { do: 'rename', from: 'aihub/snapshots', to: 'snapshots-elsewhere' },
    { do: 'cli', args: ['revert', '--expect-current', '$current', '--to', '$previous'] },
    { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  const [upgrade, reverted, status] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  assert.deepEqual([reverted.code, reverted.stdout.status, reverted.stdout.current.version], [0, 'reverted', '0.3.0-dev.2'],
    JSON.stringify(reverted));
  // dev.3 asked dev.2's pf after the stop; dev.2 asked again before its hub served (and once more as every start does).
  assert.deepEqual(commands(run).slice(-4), ['check@v0.2.4', 'check@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4']);
  assert.match(run.diagnostics, /launcher aihub-kept/);
  assert.equal(await readFile(join(run.hub, 'data/aihub.db'), 'utf8'), 'store\ndata written under dev.3\n');
  await assert.rejects(stat(join(run.hub, 'quarantine')), { code: 'ENOENT' });
  assert.deepEqual([status.stdout.state, status.stdout.quarantine], ['running', undefined]);
  assert.deepEqual([run.selection.current.version, run.selection.previous, run.bootState.lastOutcome.outcome], ['0.3.0-dev.2', null, 'reverted']);
});

test('an online revert without the upgrade snapshot of a store the previous pf refuses stops, starts again and refuses', async t => {
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] },
    { do: 'write', path: 'aihub/data/aihub.db', value: 'data written under dev.3\n', append: true },
    { do: 'rename', from: 'aihub/snapshots', to: 'snapshots-elsewhere' },
    { do: 'cli', args: ['revert', '--expect-current', '$current', '--to', '$previous'] },
    { do: 'cli', args: ['aihub', 'status'] }, { do: 'probe' }, { do: 'stop' },
  ] });
  const [upgrade, refused, status, probe] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  assert.deepEqual([refused.code, refused.stdout.status, refused.stdout.reason, refused.stdout.current.version, refused.stderr.at(-1)],
    [3, 'refused', 'revert-no-snapshot', '0.3.0-dev.3', 'revert-no-snapshot'], JSON.stringify(refused));
  // Quiesced (the engine drained) and stopped first; dev.2's pf refused the store; dev.3 started its components again.
  assert.equal(run.entries.filter(entry => entry.engine === '/ops/drain').length, 2);
  assert.deepEqual(commands(run).slice(-3), ['check@v0.2.4', 'check@v0.2.5', 'serve@v0.2.5']);
  assert.deepEqual([status.stdout.state, probe.station], ['running', 'new']);
  assert.equal(await readFile(join(run.hub, 'data/aihub.db'), 'utf8'), 'store\nmigrated v0.3.1\ndata written under dev.3\n');
  await assert.rejects(stat(join(run.hub, 'quarantine')), { code: 'ENOENT' });
  assert.deepEqual([run.selection.current.version, run.selection.previous.version, run.selection.pending], ['0.3.0-dev.3', '0.3.0-dev.2', null]);
  await assert.rejects(stat(join(run.state, 'components/transition.json')), { code: 'ENOENT' });
});
