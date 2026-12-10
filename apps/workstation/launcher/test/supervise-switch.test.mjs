// carries: apps/workstation/launcher/supervise.mjs
// The resident stage 1 end to end: a temporary image whose stage 0 is the stand-in (test/stage0.mjs),
// releases that carry this launcher, the fake pf / AIHub / station / tailscaled (one station with its engine, CONTRACT
// 附录 D), a signed channel, all inside a private network and mount namespace (test/driver.mjs, hub-run.mjs). Stage 1
// records a switch and exits 75; the stand-in runs the trial and starts the old release in rollback mode on failure.
// This file: the station's readiness verdict, the HTTPS maintenance lease and the image's seed.
import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixturePf, releaseTree } from './fixtures.mjs';
import { fixturePf28, fixtureTree28 } from './fixtures-dev28.mjs';
import { commands, hubRun } from './hub-run.mjs';

const httpsHeaders = { host: 'station.example.test:8443', origin: 'https://station.example.test:8443' };

// ---- The station's readiness verdict (an engine that refuses its start leaves the pages up, no pf socket) ----

// A committed release keeps dev.28's recoverability: an engine that refuses its start leaves the pages up (dev.28's
// pages ran beside a daemon that was down), so after the 20 s readiness window the verdict station-engine-down puts the
// release in degraded mode — the ingress open, READY sent, the station never restarted (it retries its engine itself),
// launcher-status `{state: 'degraded', reason: 'station-engine-down'}`, an upgrade refused (components-not-ready) — and
// once the engine serves (the launcher looks every 5 s) the release is running.
test('an engine that refuses its start: the pages stay up (degraded, READY), launcher-status says why, the release runs once the engine does', async t => {
  const run = await hubRun(t, { plan: [
    { do: 'write', path: 'fixture.json', value: '{"engineRefuse":["old"]}' },
    { do: 'start', until: 'launcher ready-degraded' }, { do: 'cli', args: ['launcher-status'] }, { do: 'probe' },
    { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] },
    { do: 'write', path: 'fixture.json', value: '{}' }, { do: 'wait-log', text: 'launcher engine-up', ms: 20_000 },
    { do: 'cli', args: ['launcher-status'] }, { do: 'stop' },
  ] });
  const [degraded, probe, upgrade, up, running, stopped] = run.out;
  assert.deepEqual(degraded.stdout.station, { state: 'degraded', reason: 'station-engine-down' }, run.diagnostics);
  assert.equal(probe.station, 'old');
  assert.deepEqual(upgrade.stdout, { status: 'unchanged', version: '0.3.0-dev.2', reason: 'components-not-ready' });
  assert.equal(up.found, true, run.diagnostics);
  assert.deepEqual(running.stdout.station, { state: 'running' });
  assert.deepEqual([stopped.exit, stopped.left], [0, 0]);
  assert.deepEqual(run.entries.filter(entry => entry.event === 'start').map(entry => entry.engine), ['refused']);
  // READY went to stage 0 while degraded; the station ran on from that start until the stop.
  // (The host's own update check may log between them: launcher/prefetch.mjs.)
  assert.match(run.diagnostics.replace(/^launcher update-[a-z-]+\n/gm, ''),
    /launcher station-engine-down\nlauncher ready-degraded\nstage0 ready id=\S+\nlauncher engine-up\nstage0 exit /);
});

// A candidate: the same verdict fails its trial (the reason the client knows, component-health-failed; the specific
// code in the diagnostics), the old release comes back.
test('a candidate whose engine refuses its start fails its trial with the verdict in the log', async t => {
  const run = await hubRun(t, { plan: [
    { do: 'start' }, { do: 'write', path: 'fixture.json', value: '{"engineRefuse":["new"]}' },
    { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'probe' }, { do: 'stop' },
  ] });
  const [upgrade, probe] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'component-health-failed' }, run.diagnostics);
  assert.match(run.diagnostics, /launcher station-engine-down/);
  assert.equal(probe.station, 'old');
});

// ---- Upgrade behind an HTTPS origin and the maintenance lease ----

test('upgrades behind an HTTPS origin with an authenticated, renewed maintenance lease', async t => {
  const run = await hubRun(t, { plan: [
    { do: 'start' }, { do: 'probe' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'probe' }, { do: 'stop' },
  ] });
  const [before, upgrade, after, stopped] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  assert.deepEqual([before.station, after.station, stopped.exit], ['old', 'new', 0]);
  assert.equal(run.selection.current.version, '0.3.0-dev.3');
  assert.equal(run.selection.previous.version, '0.3.0-dev.2');
  assert.deepEqual(run.entries.filter(entry => entry.from !== 'pf' && entry.event !== 'start'), [
    { from: 'old', path: '/api/web-auth', ...httpsHeaders },
    { from: 'old', path: '/api/workstation/maintenance', action: 'enter', ...httpsHeaders, signedIn: true },
    { from: 'old', engine: '/ops/drain', body: { upgrade: true, force: false } },
    { from: 'old', path: '/api/workstation/maintenance', action: 'enter', ...httpsHeaders, signedIn: true },
  ]);
});

test('releases the HTTPS maintenance lease when the engine refuses to drain', async t => {
  const run = await hubRun(t, { env: { FIXTURE_DRAIN: 'busy' }, plan: [
    { do: 'start' }, { do: 'probe' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'probe' }, { do: 'stop' },
  ] });
  const [before, upgrade, after, stopped] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'recovery-required', version: '0.3.0-dev.2', reason: 'daemon-drained-busy' }, run.diagnostics);
  assert.deepEqual([before.station, after.station, stopped.exit], ['old', 'old', 0]);
  assert.equal(run.selection.current.version, '0.3.0-dev.2');
  assert.deepEqual(run.entries.filter(entry => entry.from !== 'pf' && entry.event !== 'start'), [
    { from: 'old', path: '/api/web-auth', ...httpsHeaders },
    { from: 'old', path: '/api/workstation/maintenance', action: 'enter', ...httpsHeaders, signedIn: true },
    { from: 'old', engine: '/ops/drain', body: { upgrade: true, force: false } },
    { from: 'old', path: '/api/workstation/maintenance', action: 'leave', ...httpsHeaders, signedIn: true },
  ]);
});

test('a maintenance refusal keeps the release and names what held the station in the result\'s detail', async t => {
  const busy = [{ item: 'containers' }, { item: 'session', sessionId: 's-1', holds: ['turn', 'runtimeBusy'] }, { item: 'Not A Hold' },
    { item: 'session', sessionId: 'bad id', holds: ['turn'] }, { item: 'session', sessionId: 's-2', holds: [] }, 'writes'];
  const run = await hubRun(t, { plan: [
    { do: 'start' }, { do: 'write', path: 'fixture.json', value: JSON.stringify({ maintenanceBusy: busy }) },
    { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'probe' }, { do: 'stop' },
  ] });
  const [upgrade, probe] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'unchanged', version: '0.3.0-dev.2', reason: 'maintenance-busy',
    detail: 'containers,session:s-1:turn+runtimeBusy' }, run.diagnostics);
  assert.equal(probe.station, 'old');
  assert.equal(run.selection.current.version, '0.3.0-dev.2');
  // Refused: the lease was never held, so nothing is left to release.
  assert.deepEqual(run.entries.filter(entry => entry.path === '/api/workstation/maintenance').map(entry => entry.action), ['enter']);
});

// ---- The image's seed (stage 0 offers it; stage 1 decides, snapshots and requests the switch) ----

// Data the switch must never touch.
const retained = hub => [['polyforge-config/polyforge/cli.toml', hub ? 'api_key = "fixture-issued-key-0123456789"\n' : '# config'],
  ['polyforge-data/daemon-state', 'daemon data'], ['home/.claude/projects/history.jsonl', 'session history']];
const hubStore = [['aihub/data/aihub.db', 'store\n'], ['aihub/data/schema.json', JSON.stringify({ versions: ['v0.3.0'] })],
  ['aihub/state.json', JSON.stringify({ enabled: true, identity: { userId: 'usr_fixture1', displayName: 'Alice Example',
    createdAt: '2026-12-01T00:00:00.000Z' } })]];

// A volume committed to `volume` meets an image whose seed is `seed`: stage 0 offers the seed, stage 1 takes it.
async function seedRun(t, { volume, seed, hub = false, env = {} }) {
  const writes = [...retained(hub), ...(hub ? hubStore : [])].map(([path, value]) => ({ do: 'write', path, value }));
  const run = await hubRun(t, { volume, seed, env, plan: [...writes, { do: 'start' }, { do: 'wait-log', text: 'stage0 trial-', ms: 60_000 },
    { do: 'probe' }, { do: 'stop' }] });
  for (const [path, contents] of retained(hub)) assert.equal(await readFile(join(run.state, path), 'utf8'), contents, path);
  const entries = await readdir(join(run.state, 'components'));
  assert.equal(entries.some(name => name.startsWith('.stage-') || name.startsWith('.transition-')), false, entries.join(' '));
  await assert.rejects(stat(join(run.state, 'components/transition.json')), { code: 'ENOENT' });
  return run;
}

// A dev.13-era release: no station/launcher/, so stage 0 runs the seed's stage 1 for it (foster). Its Go-era pf runs the
// daemon (`pf supervise`) and its station is station/src.ts: the fostering launcher starts them as dev.28's did
// (legacy.mjs, 附录 B3), and when the seed fails its trial the legacy release runs on under it.
const legacyTree = () => fixtureTree28('old', fixturePf28('v0.2.4'));

test('cold boot adopts a newer seed whose pf differs from the committed release', async t => {
  const seedPf = fixturePf('v0.3.0-dev.14');
  const run = await seedRun(t, { volume: { version: '0.3.0-dev.13', files: legacyTree() },
    seed: { version: '0.3.0-dev.14', files: await releaseTree('new', seedPf) } });
  assert.match(run.diagnostics, /stage0 start id=\S+ version=0\.3\.0-dev\.13 mode=normal foster=1[\s\S]*launcher seed-accepted[\s\S]*stage0 trial-commit/);
  assert.deepEqual([run.out[1].station, run.out[2].exit], ['new', 0], run.diagnostics);
  assert.equal(run.selection.current.version, '0.3.0-dev.14');
  assert.deepEqual([run.selection.previous, run.selection.pending], [run.before, null]);
  assert.equal(await readFile(join(run.state, 'components/releases', run.selection.current.id, 'bin/pf'), 'utf8'), seedPf);
  assert.equal(await readFile(join(run.state, 'components/releases', run.before.id, 'bin/pf'), 'utf8'), fixturePf28('v0.2.4'));
  assert.equal(run.bootState.lastOutcome.kind, 'seed');
});

test('cold boot restores the committed release when the seed pf fails health', async t => {
  const run = await seedRun(t, { volume: { version: '0.3.0-dev.13', files: legacyTree() },
    seed: { version: '0.3.0-dev.14', files: await releaseTree('new', fixturePf('v0.3.0-dev.14', 'v0.3.0-dev.13')) } });
  assert.match(run.diagnostics, /launcher seed-accepted[\s\S]*stage0 trial-rollback/);
  assert.doesNotMatch(run.diagnostics, /trial-commit/);
  assert.deepEqual([run.out[1].station, run.out[2].exit], ['old', 0], run.diagnostics);
  assert.deepEqual(run.selection, { current: run.before, previous: null, pending: null });
  assert.equal(await readFile(join(run.state, 'components/releases', run.before.id, 'bin/pf'), 'utf8'), fixturePf28('v0.2.4'));
  assert.deepEqual(run.bootState.seedRejected, ['0.3.0-dev.14']);
});

test('a cold boot adopts a newer seed through the hub snapshot and its migration', async t => {
  const run = await seedRun(t, { hub: true, volume: { version: '0.3.0-dev.13', files: legacyTree() },
    seed: { version: '0.3.0-dev.14', files: await releaseTree('new', fixturePf('v0.3.0-dev.14', 'v0.3.0-dev.14', ['v0.3.0', 'v0.3.1'])) } });
  assert.match(run.diagnostics, /stage0 trial-commit/);
  assert.deepEqual(commands(run), ['snapshot@v0.2.4', 'check@v0.3.0-dev.14', 'migrate@v0.3.0-dev.14', 'serve@v0.3.0-dev.14']);
  const snapshots = await readdir(join(run.hub, 'snapshots'));
  assert.deepEqual(snapshots.map(name => name.replace(/^\d{8}T\d{6}Z-/, '')), ['0.3.0-dev.13-to-0.3.0-dev.14']);
  assert.deepEqual(JSON.parse(await readFile(join(run.hub, 'data/schema.json'), 'utf8')).versions, ['v0.3.0', 'v0.3.1']);
  await assert.rejects(stat(join(run.hub, 'upgrade.json')), { code: 'ENOENT' });
});

test('a cold boot whose newer seed fails health restores the hub snapshot', async t => {
  const run = await seedRun(t, { hub: true, volume: { version: '0.3.0-dev.13', files: legacyTree() },
    seed: { version: '0.3.0-dev.14', files: await releaseTree('new', fixturePf('v0.3.0-dev.14', 'v0.3.0-dev.14', ['v0.3.0', 'v0.3.1']), false) } });
  assert.match(run.diagnostics, /stage0 trial-rollback[\s\S]*launcher aihub-restored/);
  assert.deepEqual(commands(run), ['snapshot@v0.2.4', 'check@v0.3.0-dev.14', 'migrate@v0.3.0-dev.14', 'serve@v0.3.0-dev.14',
    'restore@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4']);
  assert.deepEqual(run.selection, { current: run.before, previous: null, pending: null });
  assert.deepEqual(JSON.parse(await readFile(join(run.hub, 'data/schema.json'), 'utf8')).versions, ['v0.3.0']);
  assert.equal(await readFile(join(run.hub, 'data/aihub.db'), 'utf8'), 'store\n');
});

// tryBootSeed across two stages: a committed release with its own stage 1 and a
// newer seed whose pf is the same or another build; healthy, it commits; failing its health, the old release returns.
for (const healthy of [true, false]) for (const pfChange of ['same', 'changed']) {
  test(`a newer seed with ${pfChange} pf ${healthy ? 'commits after health' : 'rolls back on failed health'}`, async t => {
    const oldPf = fixturePf('v0.2.4');
    const pf = pfChange === 'same' ? oldPf : fixturePf('v0.2.4-rebuilt', 'v0.2.4-rebuilt');
    const run = await seedRun(t, { volume: { version: '0.3.0-dev.1', files: await releaseTree('old', oldPf) },
      seed: { version: '0.3.0-dev.2', files: await releaseTree('new', pf, healthy) } });
    assert.match(run.diagnostics, /stage0 start id=\S+ version=0\.3\.0-dev\.1 mode=normal foster=0/);
    const candidate = run.bootState.lastOutcome.to;
    assert.equal(candidate.version, '0.3.0-dev.2', run.diagnostics);
    assert.equal(await readFile(join(run.state, 'components/releases', candidate.id, 'web/index.html'), 'utf8'), '<title>new</title>');
    assert.deepEqual(run.selection, healthy ? { current: candidate, previous: run.before, pending: null }
      : { current: run.before, previous: null, pending: null });
    assert.equal(run.out[1].station, healthy ? 'new' : 'old');
    if (healthy) assert.equal(await readFile(join(run.state, 'components/releases', candidate.id, 'bin/pf'), 'utf8'), pf);
    assert.equal(await readFile(join(run.state, 'components/releases', run.before.id, 'bin/pf'), 'utf8'), oldPf);
  });
}
