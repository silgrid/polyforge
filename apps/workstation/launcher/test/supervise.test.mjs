// carries: apps/workstation/launcher/supervise.mjs
// The resident stage 1 end to end, ported from the dev.25 runtime.test.mjs (the AIHub, tailscaled, upgrade, lease,
// seed and stop cases): a temporary image whose bundle.mjs is the stage 0 stand-in (test/stage0.mjs), releases that
// carry this launcher, the fake pf / AIHub / station / tailscaled (the dev.29 shape: one station with its engine, CONTRACT
// 附录 D), a signed channel in the new format, all inside a private
// network and mount namespace (test/driver.mjs). Where dev.25 booted the candidate itself, stage 1 now records the
// transition and exits 75; the stand-in runs the trial and starts the old release in rollback mode on failure.
import assert from 'node:assert/strict';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fixturePf, releaseTree } from './fixtures.mjs';
import { fixturePf28, fixtureTree28 } from './fixtures-dev28.mjs';
import { commands, hubRun } from './hub-run.mjs';

const owner = { PF_STATION_AIHUB_DEFAULT: 'on', PF_STATION_OWNER_LOGIN: 'alice', PF_STATION_OWNER_NAME: 'Alice Example' };
const issuedKey = 'fixture-issued-key-0123456789';
const httpsHeaders = { host: 'station.example.test:8443', origin: 'https://station.example.test:8443' };

// ---- The built-in AIHub (polyforge#286): the third supervised component ----

test('the built-in AIHub starts as the third component, binds its key, persists its switch and restarts with backoff',
  async t => {
    const run = await hubRun(t, { env: owner, plan: [
      { do: 'start' }, { do: 'until', state: 'running', ms: 10_000 },
      { do: 'cli', args: ['aihub', 'stop'] }, { do: 'stop' },
      { do: 'start' }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'cli', args: ['aihub', 'start'] },
      { do: 'kill-hub' }, { do: 'until', state: 'failed', ms: 3000 }, { do: 'until', state: 'running', ms: 20_000 },
      { do: 'write', path: 'fixture.json', value: '{"work":{"pending":1,"running":0}}' },
      { do: 'cli', args: ['aihub', 'stop'] }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
    ] });
    const [first, stopped, exit1, again, started, failed, back, busy, after, exit2] = run.out;
    const admin = { userId: 'usr_fixture1', displayName: 'Alice Example', login: 'alice' };
    assert.deepEqual(first.status, { enabled: true, state: 'running', admin, address: '127.0.0.1:8420',
      ...(first.status.usage && { usage: first.status.usage }), snapshots: [] }, run.diagnostics);
    assert.deepEqual([stopped.code, stopped.stdout.state, stopped.stdout.enabled], [0, 'stopped', false]);
    assert.deepEqual([exit1.exit, exit2.exit, exit1.left, exit2.left], [0, 0, 0, 0]);
    // PF_STATION_AIHUB_DEFAULT=on applies only while state.json is absent: the stop persists.
    assert.deepEqual([again.code, again.stdout.state, again.stdout.admin], [0, 'stopped', admin]);
    assert.deepEqual([started.code, started.stdout.state], [0, 'running']);
    assert.equal(failed.status.reason, 'aihub-start-failed');
    assert.ok(Array.isArray(failed.status.log) && failed.status.log.length <= 50);
    assert.ok(back.status.state === 'running' && back.ms >= 3000, JSON.stringify(back));
    assert.deepEqual([busy.code, busy.stdout, busy.stderr.slice(-2)], [1, undefined, ['{"running":0,"pending":1}', 'aihub-busy']]);
    assert.equal(after.stdout.state, 'running');
    // One identity, issued before the hub first served; the key went to the default Cell once the station ran. The
    // stopped boot ran nothing; each later start checked the schema first, and the restart after the kill -9 checked
    // the store itself before that (dev.31: quickcheck, the running.json marker the killed hub left).
    assert.deepEqual(commands(run), ['init', 'serve', 'config', 'config', 'rotate', 'check', 'serve', 'quickcheck', 'check', 'serve']
      .map(item => `${item}@v0.2.4`));
    assert.deepEqual(run.pf.filter(entry => entry.init).map(entry => entry.init), [['--email=owner@builtin.polyforge.local',
      '--display-name=Alice Example', '--role=admin', '--project=', '--key-name=builtin-owner']]);
    assert.deepEqual(run.pf.filter(entry => entry.config || entry.rotate).map(entry => entry.config ?? entry.rotate),
      ['server', 'user_id', issuedKey.length]);
    const state = JSON.parse(await readFile(join(run.hub, 'state.json'), 'utf8'));
    assert.deepEqual([state.enabled, state.identity.userId, state.identity.displayName, state.identity.login], [true, 'usr_fixture1', 'Alice Example', 'alice']);
    assert.equal((await stat(join(run.hub, 'state.json'))).mode & 0o777, 0o600);
    await assert.rejects(stat(join(run.hub, '.issue')), { code: 'ENOENT' });
    assert.match(await readFile(join(run.state, 'polyforge-config/polyforge/cli.toml'), 'utf8'), /^api_key = /m);
    // O-a: the release's pf library (station/hub-key.mjs) bound it in the launcher, the station verifying the key first.
    assert.deepEqual(run.entries.filter(entry => entry.engine === '/profiles/default/verify-key').length, 1);
    assert.match(await readFile(join(run.hub, 'aihub.log'), 'utf8'), /hub-key: bound usr_fixture1 \(api_key applied\)/);
    for (const text of [JSON.stringify(run.out), run.diagnostics, JSON.stringify(state), await readFile(join(run.hub, 'aihub.log'), 'utf8')]) {
      assert.equal(text.includes(issuedKey), false);
    }
  });

test('aihub start refuses a default Cell that names another AIHub, and starts once the Cell is free', async t => {
  const run = await hubRun(t, { plan: [
    { do: 'start' }, { do: 'cli', args: ['aihub', 'status'] },
    { do: 'write', path: 'polyforge-config/polyforge/cli.toml', value: 'server = "https://hub.example.test"\n' },
    { do: 'cli', args: ['aihub', 'start'] }, { do: 'cli', args: ['aihub', 'status'] },
    { do: 'write', path: 'polyforge-config/polyforge/cli.toml', value: '' },
    { do: 'cli', args: ['aihub', 'start'] }, { do: 'stop' },
  ] });
  const [initial, refused, failed, started] = run.out;
  assert.deepEqual([initial.code, initial.stdout.enabled, initial.stdout.state], [0, false, 'disabled'], run.diagnostics);
  assert.deepEqual([refused.code, refused.stdout, refused.stderr.at(-1)], [1, undefined, 'aihub-default-cell-taken']);
  assert.deepEqual([failed.code, failed.stdout.enabled, failed.stdout.state, failed.stdout.reason], [0, true, 'failed', 'aihub-default-cell-taken']);
  assert.ok(Array.isArray(failed.stdout.log));
  assert.deepEqual([started.code, started.stdout.state, started.stdout.admin.displayName], [0, 'running', 'Polyforge']);
  assert.deepEqual(commands(run), ['init', 'serve', 'config', 'config', 'rotate'].map(item => `${item}@v0.2.4`));
});

test('an upgrade snapshots the hub with the current pf before the candidate migrates it, and keeps the snapshot',
  async t => {
    const run = await hubRun(t, { env: owner, plan: [
      { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
    ] });
    const [upgrade, status, stopped] = run.out;
    assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
    assert.deepEqual(commands(run).slice(5), ['snapshot@v0.2.4', 'check@v0.2.5', 'migrate@v0.2.5', 'serve@v0.2.5']);
    const [snapshot] = await readdir(join(run.hub, 'snapshots'));
    assert.match(snapshot, /^\d{8}T\d{6}Z-0\.3\.0-dev\.2-to-0\.3\.0-dev\.3$/);
    assert.deepEqual(status.stdout.snapshots, [{ name: snapshot, createdAt: status.stdout.snapshots[0].createdAt, kind: 'upgrade',
      from: '0.3.0-dev.2', to: '0.3.0-dev.3' }]);
    assert.equal(status.stdout.state, 'running');
    assert.deepEqual(JSON.parse(await readFile(join(run.hub, 'data/schema.json'), 'utf8')).versions, ['v0.3.0', 'v0.3.1']);
    assert.deepEqual(JSON.parse(await readFile(join(run.hub, 'snapshots', snapshot, 'schema.json'), 'utf8')).versions, ['v0.3.0']);
    await assert.rejects(stat(join(run.hub, 'upgrade.json')), { code: 'ENOENT' });
    await assert.rejects(stat(join(run.hub, 'quarantine')), { code: 'ENOENT' });
    // Two stages: the candidate committed through stage 0, cleaned its transition, and stops with stage 0.
    assert.deepEqual([run.selection.current.version, run.selection.previous.version, run.selection.pending], ['0.3.0-dev.3', '0.3.0-dev.2', null]);
    await assert.rejects(stat(join(run.state, 'components/transition.json')), { code: 'ENOENT' });
    assert.deepEqual([run.bootState.lastOutcome.outcome, stopped.exit, stopped.left], ['upgraded', 0, 0]);
    assert.match(run.diagnostics, /launcher switch-requested-upgrade[\s\S]*stage0 trial-commit[\s\S]*launcher switch-committed/);
  });

test('a candidate that fails health is rolled back and the current pf restores the hub snapshot', async t => {
  const run = await hubRun(t, { env: owner, nextHealthy: false, plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  const [upgrade, status] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'component-health-failed' }, run.diagnostics);
  assert.deepEqual(commands(run).slice(5), ['snapshot@v0.2.4', 'check@v0.2.5', 'migrate@v0.2.5', 'serve@v0.2.5',
    'restore@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4']);
  const [snapshot] = await readdir(join(run.hub, 'snapshots'));
  assert.deepEqual(await readdir(join(run.hub, 'quarantine')), [snapshot]);
  assert.deepEqual(JSON.parse(await readFile(join(run.hub, 'data/schema.json'), 'utf8')).versions, ['v0.3.0']);
  assert.equal(await readFile(join(run.hub, 'data/aihub.db'), 'utf8'), 'store\n');
  assert.match(await readFile(join(run.hub, 'quarantine', snapshot, 'aihub.db'), 'utf8'), /migrated v0\.3\.1/);
  await assert.rejects(stat(join(run.hub, 'upgrade.json')), { code: 'ENOENT' });
  assert.match(run.diagnostics, /launcher aihub-restored/);
  assert.equal(status.stdout.state, 'running');
  assert.deepEqual(run.selection.current.version, '0.3.0-dev.2');
  // The candidate said why (FAIL), the old release cleaned up and deleted the transition.
  assert.deepEqual([run.bootState.lastOutcome.outcome, run.bootState.lastOutcome.reason], ['rolled-back', 'component-health-failed']);
  await assert.rejects(stat(join(run.state, 'components/transition.json')), { code: 'ENOENT' });
});

test('a failed restore holds the hub stopped until the next start restores the snapshot', async t => {
  const run = await hubRun(t, { env: owner, nextHealthy: false, plan: [
    { do: 'start' }, { do: 'write', path: 'fixture.json', value: '{"restore":"fail"}' },
    { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
    { do: 'write', path: 'fixture.json', value: '{}' }, { do: 'start' }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  const [upgrade, held, , healed] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'aihub-restore-required' }, run.diagnostics);
  assert.deepEqual([held.stdout.state, held.stdout.reason], ['failed', 'aihub-restore-required']);
  // The old pf never served the store the candidate migrated.
  assert.deepEqual(commands(run).slice(5), ['snapshot@v0.2.4', 'check@v0.2.5', 'migrate@v0.2.5', 'serve@v0.2.5',
    'restore@v0.2.4', 'restore@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4']);
  assert.match(run.diagnostics, /aihub-restore-required[\s\S]*launcher aihub-restored/);
  assert.equal(healed.stdout.state, 'running');
  assert.deepEqual(JSON.parse(await readFile(join(run.hub, 'data/schema.json'), 'utf8')).versions, ['v0.3.0']);
  await assert.rejects(stat(join(run.hub, 'upgrade.json')), { code: 'ENOENT' });
  // The rolled-back release reported what it left behind (REASON → lastOutcome.notes).
  assert.deepEqual(run.bootState.lastOutcome.notes, ['aihub-restore-required']);
});

test('an upgrade refuses a hub store that fails its integrity check and leaves it untouched', async t => {
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'start' }, { do: 'write', path: 'aihub/data/aihub.db', value: 'corrupt\n', append: true },
    { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'stop' },
  ] });
  assert.deepEqual(run.out[0].stdout, { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'aihub-integrity-failed' }, run.diagnostics);
  assert.deepEqual(commands(run).slice(5), ['snapshot@v0.2.4', 'check@v0.2.4', 'serve@v0.2.4']);
  assert.equal(await readFile(join(run.hub, 'data/aihub.db'), 'utf8'), 'store\ncorrupt\n');
  assert.deepEqual(await readdir(join(run.hub, 'snapshots')), []);
  await assert.rejects(stat(join(run.hub, 'upgrade.json')), { code: 'ENOENT' });
  // Nothing switched: no transition, no outcome.
  await assert.rejects(stat(join(run.state, 'components/transition.json')), { code: 'ENOENT' });
  assert.equal(run.bootState.lastOutcome, null);
});

test('an upgrade with the hub disabled takes no snapshot and runs no hub command', async t => {
  const run = await hubRun(t, { plan: [{ do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'stop' }] });
  assert.deepEqual(run.out[0].stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  assert.deepEqual(run.pf, []);
  await assert.rejects(stat(join(run.hub, 'snapshots')), { code: 'ENOENT' });
});

test('an upgrade without room for the hub snapshot changes nothing', async t => {
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'mount' }, { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  assert.deepEqual(run.out[0].stdout, { status: 'unchanged', version: '0.3.0-dev.2', reason: 'aihub-snapshot-space' }, run.diagnostics);
  assert.equal(run.out[1].stdout.state, 'running');
  assert.deepEqual(commands(run), ['init', 'serve', 'config', 'config', 'rotate'].map(item => `${item}@v0.2.4`));
  assert.deepEqual(run.entries.filter(entry => entry.engine === '/ops/drain'), []);
  assert.deepEqual([run.selection.current.version, run.selection.pending], ['0.3.0-dev.2', null]);
});

test('aihub status answers at once while a slow start holds the operation lock', async t => {
  const run = await hubRun(t, { env: { PF_STATION_OWNER_LOGIN: 'alice' }, plan: [
    { do: 'start' }, { do: 'write', path: 'fixture.json', value: '{"hubDelay":5000}' },
    { do: 'cli', args: ['aihub', 'start'], background: true }, { do: 'sleep', ms: 1500 },
    { do: 'cli', args: ['aihub', 'status'] }, { do: 'cli', args: ['aihub', 'stop'] }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] },
    { do: 'cli', args: ['aihub', 'status'] }, { do: 'join' }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  const [during, stop, upgrade, still, started, after] = run.out;
  assert.deepEqual([during.code, during.stdout.enabled, during.stdout.state, during.stdout.admin?.displayName], [0, true, 'starting', 'alice'], run.diagnostics);
  assert.ok(during.ms < 2000 && still.ms < 2000, `${during.ms} ${still.ms}`);
  assert.deepEqual([stop.code, stop.stderr.at(-1)], [1, 'operation-in-progress']);
  assert.deepEqual(upgrade.stdout, { status: 'unchanged', version: '0.3.0-dev.2', reason: 'operation-in-progress' });
  assert.equal(still.stdout.state, 'starting');
  assert.deepEqual([started.code, started.stdout.state], [0, 'running']);
  assert.ok(started.ms >= 4000, String(started.ms));
  assert.equal(after.stdout.state, 'running');
});

// The two states a kill between `pf aihub init` and `pf cell rotate-key` leaves: the key file still there (the
// binding resumes), or gone too (init reissues the key for the same user, found by its email).
test('a start resumes an interrupted key binding and reissues a lost key for the same administrator', async t => {
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'start' }, { do: 'stop' },
    { do: 'write', path: 'polyforge-config/polyforge/cli.toml', value: '' },
    { do: 'write', path: 'aihub/.issue/key', value: `${issuedKey}\n` },
    { do: 'start' }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
    { do: 'write', path: 'polyforge-config/polyforge/cli.toml', value: '' },
    { do: 'start' }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  const [, resumed, , reissued] = run.out;
  assert.deepEqual([resumed.stdout.state, reissued.stdout.state], ['running', 'running'], run.diagnostics);
  assert.deepEqual(commands(run), ['init', 'serve', 'config', 'config', 'rotate', 'check', 'serve', 'config', 'config', 'rotate',
    'check', 'init', 'serve', 'config', 'config', 'rotate'].map(item => `${item}@v0.2.4`));
  const state = JSON.parse(await readFile(join(run.hub, 'state.json'), 'utf8'));
  assert.deepEqual([state.identity.userId, reissued.stdout.admin.userId], ['usr_fixture1', 'usr_fixture1']);
  await assert.rejects(stat(join(run.hub, '.issue')), { code: 'ENOENT' });
  assert.match(await readFile(join(run.state, 'polyforge-config/polyforge/cli.toml'), 'utf8'), /^api_key = /m);
});

// A switch whose restore failed keeps its journal, the only record of the snapshot to restore. A later upgrade is
// refused before it drains anything (aihub-restore-required): it neither overwrites that journal nor snapshots the
// store the candidate migrated.
test('an upgrade waits while an earlier switch still needs its restore, and keeps that switch\'s journal', async t => {
  const run = await hubRun(t, { env: owner, nextHealthy: false, plan: [
    { do: 'start' }, { do: 'write', path: 'fixture.json', value: '{"restore":"fail"}' },
    { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'read', path: 'aihub/upgrade.json' },
    { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'read', path: 'aihub/upgrade.json' }, { do: 'stop' },
  ] });
  const [first, journal, second, kept] = run.out;
  assert.deepEqual(first.stdout, { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'aihub-restore-required' }, run.diagnostics);
  assert.deepEqual(second.stdout, { status: 'unchanged', version: '0.3.0-dev.2', reason: 'aihub-restore-required' });
  assert.equal(JSON.parse(journal.value).phase, 'candidate-touched');
  assert.equal(kept.value, journal.value);
  assert.deepEqual(commands(run).filter(item => item.startsWith('snapshot')), ['snapshot@v0.2.4']);
  assert.equal(run.entries.filter(entry => entry.engine === '/ops/drain').length, 1);
  assert.equal(run.selection.current.version, '0.3.0-dev.2');
});

// A candidate whose pf needs no migration never touches the store: when it fails, the rollback drops the snapshot and
// restores nothing, so no copy of the store goes to quarantine.
test('a candidate that fails without migrating the hub store leaves it in place and drops the snapshot', async t => {
  const run = await hubRun(t, { env: owner, nextHealthy: false, nextSchema: ['v0.3.0'], plan: [
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  const [upgrade, status] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'component-health-failed' }, run.diagnostics);
  assert.deepEqual(commands(run).slice(5), ['snapshot@v0.2.4', 'check@v0.2.5', 'serve@v0.2.5', 'check@v0.2.4', 'serve@v0.2.4']);
  assert.match(run.diagnostics, /launcher aihub-snapshot-discarded/);
  assert.deepEqual(await readdir(join(run.hub, 'snapshots')), []);
  await assert.rejects(stat(join(run.hub, 'quarantine')), { code: 'ENOENT' });
  await assert.rejects(stat(join(run.hub, 'upgrade.json')), { code: 'ENOENT' });
  assert.equal(status.stdout.state, 'running');
});

// The hub had already failed under the current release (the default Cell names another AIHub): the update does not
// count it, so the host updates and the hub keeps its failure.
test('an update is not held back by a hub that was not running before it', async t => {
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'write', path: 'polyforge-config/polyforge/cli.toml', value: 'server = "https://hub.example.test"\n' },
    { do: 'start' }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'cli', args: ['aihub', 'status'] }, { do: 'stop' },
  ] });
  const [upgrade, status] = run.out;
  assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: '0.3.0-dev.3' }, run.diagnostics);
  assert.deepEqual([status.stdout.state, status.stdout.reason], ['failed', 'aihub-default-cell-taken']);
  assert.equal(run.selection.current.version, '0.3.0-dev.3');
  await assert.rejects(stat(join(run.hub, 'upgrade.json')), { code: 'ENOENT' });
});

// A hub that was running stays part of the candidate's health gate.
test('a hub that was running before an update still fails a candidate it cannot run under', async t => {
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'start' }, { do: 'write', path: 'fixture.json', value: '{"migrate":"fail"}' },
    { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'stop' },
  ] });
  assert.deepEqual(run.out[0].stdout, { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'aihub-migrate-failed' }, run.diagnostics);
  assert.deepEqual(commands(run).slice(5), ['snapshot@v0.2.4', 'check@v0.2.5', 'migrate@v0.2.5', 'restore@v0.2.4', 'check@v0.2.4',
    'serve@v0.2.4']);
});

// The hub is on but has no store yet (its first start found the default Cell taken), and the Cell is free when an
// update comes: the candidate creates the store with its own schema. When the candidate fails, that store goes to
// quarantine and the current pf creates its own, never leaving one the current pf refuses (aihub-schema-newer).
test('a failed candidate that created the hub store leaves none the current pf refuses', async t => {
  const run = await hubRun(t, { env: owner, nextHealthy: false, plan: [
    { do: 'write', path: 'polyforge-config/polyforge/cli.toml', value: 'server = "https://hub.example.test"\n' },
    { do: 'start' }, { do: 'cli', args: ['aihub', 'status'] },
    { do: 'write', path: 'polyforge-config/polyforge/cli.toml', value: '' },
    { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'until', state: 'running', ms: 10_000 }, { do: 'stop' },
  ] });
  const [taken, upgrade, after] = run.out;
  assert.equal(taken.stdout.reason, 'aihub-default-cell-taken', run.diagnostics);
  assert.deepEqual(upgrade.stdout, { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'component-health-failed' }, run.diagnostics);
  assert.equal(after.status.state, 'running', JSON.stringify(after.status));
  assert.deepEqual(commands(run), ['init@v0.2.5', 'serve@v0.2.5', 'init@v0.2.4', 'serve@v0.2.4', 'config@v0.2.4', 'config@v0.2.4',
    'rotate@v0.2.4']);
  assert.deepEqual(JSON.parse(await readFile(join(run.hub, 'data/schema.json'), 'utf8')).versions, ['v0.3.0']);
  const [aside] = await readdir(join(run.hub, 'quarantine'));
  assert.match(aside, /^\d{8}T\d{6}Z-0\.3\.0-dev\.2-to-0\.3\.0-dev\.3$/);
  assert.deepEqual(JSON.parse(await readFile(join(run.hub, 'quarantine', aside, 'schema.json'), 'utf8')).versions, ['v0.3.0', 'v0.3.1']);
  await assert.rejects(stat(join(run.hub, 'upgrade.json')), { code: 'ENOENT' });
});

// SIGTERM while the first boot is still starting the station (it answers 2 s after its start and takes 3 s to exit):
// the launcher waits for that boot, stops the station it started meanwhile and the hub, and exits, never 65 s later
// with the station and the hub left running. The station gets one SIGTERM however often a stop is asked for: a second
// one would end its engine's shutdown at once.
test('a stop during the first boot waits for it, then stops every component', async t => {
  const run = await hubRun(t, { env: owner, plan: [
    { do: 'write', path: 'fixture.json', value: '{"stationDelay":2000,"stationTermDelay":3000}' },
    { do: 'start', wait: 'station' }, { do: 'stop' },
  ] });
  const [stopped] = run.out;
  assert.deepEqual([stopped.exit, stopped.hubs, stopped.left], [0, 0, 0], run.diagnostics);
  assert.ok(stopped.ms < 20_000, String(stopped.ms));
  assert.deepEqual(commands(run), ['init@v0.2.4', 'serve@v0.2.4']);
  assert.deepEqual(run.entries.filter(entry => entry.event === 'second-sigterm'), []);
});

// ---- The station's readiness verdict (F1: an engine that refuses its start leaves the pages up, no pf socket) ----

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
  assert.match(run.diagnostics, /launcher station-engine-down\nlauncher ready-degraded\nstage0 ready id=\S+\nlauncher engine-up\nstage0 exit /);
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

// ---- Remote access (polyforge#286 D25): tailscaled, the fourth supervised component ----

const tsArgs = ts => ['--tun=userspace-networking', `--statedir=${ts}/state`, `--socket=${ts}/tailscaled.sock`, '--port=0',
  '--no-logs-no-support'];
const tsEnv = ['HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'LANG', 'LC_ALL', 'NO_PROXY', 'PATH', 'SSL_CERT_DIR', 'SSL_CERT_FILE', 'TS_LOGS_DIR',
  'TZ', 'http_proxy', 'https_proxy', 'no_proxy'];
const tsEvents = (run, event) => run.tsEvents.filter(entry => entry.event === event).map(entry => entry.version);

test('tailscaled starts and stops as the fourth component, keeps its switch across launcher restarts, restarts with backoff and rotates its log',
  async t => {
    const run = await hubRun(t, { tailscale: { versions: ['1.2.3'], current: '1.2.3' }, plan: [
      { do: 'start' }, { do: 'cli', args: ['tailscale', 'status'] }, { do: 'cli', args: ['tailscale', 'start', 'Bad_Host'] },
      { do: 'cli', args: ['tailscale', 'start', 'polyforge'] }, { do: 'backend' }, { do: 'pids' }, { do: 'ls' },
      { do: 'stop' }, { do: 'pids' },
      { do: 'write', path: 'tailscale/fixture.json', value: '{"1.2.3":{"spam":11264}}' },
      { do: 'start' }, { do: 'until', what: 'tailscale', state: 'running', ms: 15_000 },
      { do: 'write', path: 'tailscale/fixture.json', value: '{}' },
      { do: 'kill-ts' }, { do: 'until', what: 'tailscale', state: 'failed', ms: 3000 },
      { do: 'until', what: 'tailscale', state: 'running', ms: 20_000 },
      { do: 'cli', args: ['tailscale', 'stop'] }, { do: 'pids' }, { do: 'stop' },
      { do: 'start' }, { do: 'cli', args: ['tailscale', 'status'] }, { do: 'stop' },
    ] });
    const [initial, invalid, started, backend, pids, listing, exit1, gone, booted, failed, back, stopped, none, exit2,
      kept, exit3] = run.out;
    assert.deepEqual(initial.stdout, { enabled: false, state: 'disabled', version: '1.2.3' }, run.diagnostics);
    assert.deepEqual([invalid.code, invalid.stdout, invalid.stderr.at(-1)], [1, undefined, 'tailscale-hostname-invalid']);
    assert.deepEqual([started.code, started.stdout], [0, { enabled: true, state: 'running', hostname: 'polyforge', version: '1.2.3' }]);
    assert.equal(backend.state, 'NeedsLogin');
    assert.equal(pids.pids.length, 1);
    assert.deepEqual(listing.entries.map(entry => `${entry.name} ${entry.type}`), ['bin dir', 'current file', 'events.jsonl file',
      'remote.json file', 'state dir', 'tailscaled.log file', 'tailscaled.sock socket']);
    // A launcher stop ends tailscaled; the next launcher starts it again from remote.json.
    assert.deepEqual([exit1.exit, gone.pids, exit2.exit, exit3.exit], [0, [], 0, 0]);
    assert.equal(booted.status.state, 'running');
    assert.deepEqual([failed.status.state, failed.status.reason, failed.status.version], ['failed', 'tailscale-start-failed', '1.2.3']);
    assert.ok(failed.status.log.length <= 50 && failed.status.log.some(line => /launcher: tailscaled 1\.2\.3 exited \(SIGKILL\)/.test(line)),
      JSON.stringify(failed.status.log));
    assert.ok(back.status.state === 'running' && back.ms >= 3000, JSON.stringify(back));
    assert.deepEqual([stopped.code, stopped.stdout], [0, { enabled: false, state: 'stopped', hostname: 'polyforge', version: '1.2.3' }]);
    assert.deepEqual(none.pids, []);
    // Off persists: the third launcher starts nothing.
    assert.deepEqual(kept.stdout, { enabled: false, state: 'stopped', hostname: 'polyforge', version: '1.2.3' });
    assert.deepEqual(tsEvents(run, 'start'), ['1.2.3', '1.2.3', '1.2.3']);
    assert.deepEqual(tsEvents(run, 'term'), ['1.2.3', '1.2.3']);
    assert.match(run.diagnostics, /launcher tailscale-exited\nlauncher tailscale-start-failed\n/);
    for (const start of run.tsEvents.filter(entry => entry.event === 'start')) {
      assert.deepEqual([start.args, start.cwd, start.home, start.logs], [tsArgs(run.ts), run.ts, `${run.ts}/state`, `${run.ts}/state`]);
      assert.ok(start.env.every(key => tsEnv.includes(key)), start.env.join(' '));
    }
    assert.deepEqual(JSON.parse(await readFile(join(run.ts, 'remote.json'), 'utf8')), { enabled: false, hostname: 'polyforge' });
    for (const [path, mode] of [['', 0o700], ['state', 0o700], ['remote.json', 0o600], ['tailscaled.log', 0o600], ['tailscaled.log.1', 0o600]]) {
      assert.equal((await stat(join(run.ts, path))).mode & 0o777, mode, path);
    }
    // 11 MiB at one start: the log turned over once and neither file passes 10 MiB.
    for (const name of ['tailscaled.log', 'tailscaled.log.1']) assert.ok((await stat(join(run.ts, name))).size <= 10 * 1024 * 1024, name);
    assert.match(await readFile(join(run.ts, 'tailscaled.log'), 'utf8'), /fake tailscaled 1\.2\.3 starting/);
  });

test('tailscale status answers at once while a slow start holds the tailscale lock, which the hub does not share',
  async t => {
    const run = await hubRun(t, { tailscale: { versions: ['1.2.3'] }, plan: [
      { do: 'start' }, { do: 'cli', args: ['tailscale', 'status'] }, { do: 'cli', args: ['tailscale', 'start'] },
      { do: 'cli', args: ['tailscale', 'status'] }, { do: 'write', path: 'tailscale/current', value: '1.2.3\n' },
      { do: 'write', path: 'tailscale/fixture.json', value: '{"1.2.3":{"delay":4000}}' },
      { do: 'cli', args: ['tailscale', 'start'], background: true }, { do: 'sleep', ms: 1500 },
      { do: 'cli', args: ['tailscale', 'status'] }, { do: 'cli', args: ['tailscale', 'stop'] }, { do: 'cli', args: ['aihub', 'status'] },
      { do: 'raw', input: { command: 'tailscale', action: 'restart', hostname: 'polyforge' } },
      { do: 'raw', input: { command: 'tailscale', action: 'status' } },
      { do: 'join' }, { do: 'cli', args: ['tailscale', 'status'] }, { do: 'stop' },
    ] });
    const [missing, refused, still, during, busy, hub, invalid, raw, started, after] = run.out;
    assert.deepEqual([missing.code, missing.stdout], [0, { enabled: false, state: 'not-installed' }], run.diagnostics);
    assert.deepEqual([refused.code, refused.stderr.at(-1)], [1, 'tailscale-not-installed']);
    assert.deepEqual(still.stdout, missing.stdout);
    assert.deepEqual([during.code, during.stdout], [0, { enabled: true, state: 'starting', version: '1.2.3' }]);
    assert.ok(during.ms < 2000 && hub.ms < 2000, `${during.ms} ${hub.ms}`);
    assert.deepEqual([busy.code, busy.stdout, busy.stderr.at(-1)], [1, undefined, 'operation-in-progress']);
    assert.deepEqual([hub.code, hub.stdout.state], [0, 'disabled']);
    // The control socket's shapes: {error} for a refusal, {value: status} for an answer.
    assert.deepEqual(invalid.answer, { error: 'invalid-command' });
    assert.deepEqual(raw.answer, { value: { enabled: true, state: 'starting', version: '1.2.3' } });
    assert.deepEqual([started.code, started.stdout.state], [0, 'running']);
    assert.ok(started.ms >= 3000, String(started.ms));
    assert.equal(after.stdout.state, 'running');
  });

test('tailscale restart runs the new current after an update and falls back to the previous version unless it settles in 20 s',
  async t => {
    const run = await hubRun(t, { tailscale: { versions: ['1.2.3', '1.2.4', '1.2.5', '1.2.6'], current: '1.2.3',
      remote: { enabled: true, hostname: 'polyforge' }, fixture: { '1.2.4': { crash: true }, '1.2.5': { backend: 'Starting' } } }, plan: [
      { do: 'start' }, { do: 'until', what: 'tailscale', state: 'running', ms: 15_000 },
      { do: 'write', path: 'tailscale/current', value: '1.2.4\n' }, { do: 'cli', args: ['tailscale', 'restart'] },
      { do: 'cli', args: ['tailscale', 'status'] }, { do: 'read', path: 'tailscale/current' },
      { do: 'write', path: 'tailscale/current', value: '1.2.5\n' }, { do: 'cli', args: ['tailscale', 'restart'] },
      { do: 'cli', args: ['tailscale', 'status'] }, { do: 'read', path: 'tailscale/current' },
      { do: 'write', path: 'tailscale/current', value: '1.2.6\n' }, { do: 'cli', args: ['tailscale', 'restart'] },
      { do: 'cli', args: ['tailscale', 'stop'] },
      { do: 'write', path: 'tailscale/current', value: '1.2.3\n' }, { do: 'cli', args: ['tailscale', 'restart'] }, { do: 'stop' },
    ] });
    const [first, crashed, back1, current1, stuck, back2, current2, updated, stopped, off] = run.out;
    assert.deepEqual(first.status, { enabled: true, state: 'running', hostname: 'polyforge', version: '1.2.3' }, run.diagnostics);
    // A version that crashes at once.
    assert.deepEqual([crashed.code, crashed.stdout, crashed.stderr.at(-1)], [1, undefined, 'tailscale-update-failed']);
    assert.deepEqual([back1.stdout.state, back1.stdout.version, current1.value], ['running', '1.2.3', '1.2.3\n']);
    // A version whose daemon never settles (BackendState Starting) is given 20 s.
    assert.deepEqual([stuck.code, stuck.stderr.at(-1)], [1, 'tailscale-update-failed']);
    assert.ok(stuck.ms >= 20_000 && stuck.ms < 45_000, String(stuck.ms));
    assert.deepEqual([back2.stdout.state, back2.stdout.version, current2.value], ['running', '1.2.3', '1.2.3\n']);
    assert.deepEqual([updated.code, updated.stdout], [0, { enabled: true, state: 'running', hostname: 'polyforge', version: '1.2.6' }]);
    assert.deepEqual([stopped.code, stopped.stdout.state], [0, 'stopped']);
    // Off, a restart starts nothing: it reports the version current names.
    assert.deepEqual([off.code, off.stdout], [0, { enabled: false, state: 'stopped', hostname: 'polyforge', version: '1.2.3' }]);
    assert.deepEqual(tsEvents(run, 'start'), ['1.2.3', '1.2.4', '1.2.3', '1.2.5', '1.2.3', '1.2.6']);
    assert.equal(run.diagnostics.match(/launcher tailscale-update-rolled-back/g).length, 2);
    // Every version stays on disk: pruning is the installer's.
    assert.deepEqual((await readdir(join(run.ts, 'bin'))).sort(), ['1.2.3', '1.2.4', '1.2.5', '1.2.6']);
  });

// ---- Remote access across a switch (owner Q4: tailscaled stops with the old release and starts with the next) ----

for (const healthy of [true, false]) {
  test(`tailscaled stops for a Bundle upgrade that ${healthy ? 'commits' : 'rolls back'} and runs again under the release that serves next`,
    async t => {
      const run = await hubRun(t, { nextHealthy: healthy, tailscale: { versions: ['1.2.3'], current: '1.2.3',
        remote: { enabled: true } }, plan: [
        { do: 'start' }, { do: 'until', what: 'tailscale', state: 'running', ms: 15_000 }, { do: 'pids' },
        { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'until', what: 'tailscale', state: 'running', ms: 15_000 },
        { do: 'pids' }, { do: 'backend' }, { do: 'cli', args: ['tailscale', 'status'] }, { do: 'stop' },
      ] });
      const [first, before, upgrade, rerun, after, backend, status] = run.out;
      assert.equal(first.status.state, 'running', run.diagnostics);
      assert.deepEqual(upgrade.stdout, healthy ? { status: 'upgraded', version: '0.3.0-dev.3' }
        : { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'component-health-failed' });
      assert.equal(run.selection.current.version, healthy ? '0.3.0-dev.3' : '0.3.0-dev.2');
      // One process at a time, a new one after the switch, on the same state and socket.
      assert.equal(before.pids.length, 1);
      assert.equal(rerun.status.state, 'running');
      assert.equal(after.pids.length, 1);
      assert.notDeepEqual(after.pids, before.pids);
      assert.equal(backend.state, 'NeedsLogin');
      assert.deepEqual(status.stdout, { enabled: true, state: 'running', version: '1.2.3' });
      // dev.3 healthy: the old release, then the candidate. Rolled back: the old one, the candidate, the old one again.
      const runs = healthy ? 2 : 3;
      assert.deepEqual([tsEvents(run, 'start').length, tsEvents(run, 'term').length], [runs, runs]);
    });
}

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

// The dev.25 unit cases of tryBootSeed, now across two stages: an M-era committed release (its own stage 1) and a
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

// Optional: PF_TEST_TAILSCALE_DIR names a directory holding the real `tailscale` and `tailscaled` (the official
// static tarball). The same component, unchanged, in userspace networking without login.
const realTailscale = process.env.PF_TEST_TAILSCALE_DIR;
test('the real tailscaled runs as the fourth component and starts again under the release a switch brings', {
  skip: !realTailscale && 'set PF_TEST_TAILSCALE_DIR to run the real binaries',
}, async t => {
  const version = execFileSync(join(realTailscale, 'tailscale'), ['version'], { encoding: 'utf8' }).split('\n')[0].trim();
  const run = await hubRun(t, { tailscale: { versions: [version], current: version, real: realTailscale }, plan: [
    { do: 'start' }, { do: 'cli', args: ['tailscale', 'status'] }, { do: 'cli', args: ['tailscale', 'start', 'polyforge-test'] },
    { do: 'backend' }, { do: 'ls' }, { do: 'pids' },
    { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'until', what: 'tailscale', state: 'running', ms: 20_000 }, { do: 'pids' },
    { do: 'kill-ts' }, { do: 'until', what: 'tailscale', state: 'failed', ms: 3000 },
    { do: 'until', what: 'tailscale', state: 'running', ms: 20_000 }, { do: 'backend' },
    { do: 'cli', args: ['tailscale', 'stop'] }, { do: 'pids' }, { do: 'cli', args: ['tailscale', 'restart'] },
    { do: 'cli', args: ['tailscale', 'start'] }, { do: 'backend' }, { do: 'stop' },
  ] });
  for (const step of run.out) t.diagnostic(JSON.stringify(step));
  const [disabled, started, backend, listing, before, upgrade, rerun, after, failed, back, backend2, stopped, none, off, again,
    backend3] = run.out;
  assert.deepEqual(disabled.stdout, { enabled: false, state: 'disabled', version }, run.diagnostics);
  assert.deepEqual(started.stdout, { enabled: true, state: 'running', hostname: 'polyforge-test', version });
  assert.deepEqual([backend.state, backend2.state, backend3.state], ['NeedsLogin', 'NeedsLogin', 'NeedsLogin']);
  assert.deepEqual(listing.entries.find(entry => entry.name === 'tailscaled.sock')?.type, 'socket');
  assert.deepEqual(listing.entries.find(entry => entry.name === 'state'), { name: 'state', type: 'dir', mode: '700' });
  assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: '0.3.0-dev.3' });
  // Owner Q4: a switch stops tailscaled with the old release; the new release starts it again on the same state.
  assert.equal(before.pids.length, 1);
  assert.equal(rerun.status.state, 'running');
  assert.equal(after.pids.length, 1);
  assert.notDeepEqual(after.pids, before.pids);
  assert.deepEqual([failed.status.state, failed.status.reason], ['failed', 'tailscale-start-failed']);
  assert.equal(back.status.state, 'running');
  assert.deepEqual([stopped.stdout.state, none.pids, off.stdout.state, again.stdout.state], ['stopped', [], 'stopped', 'running']);
  // Its log configuration stays in its state directory (TS_LOGS_DIR), nothing under HOME or /var/lib.
  assert.ok((await readdir(join(run.ts, 'state'))).includes('tailscaled.log.conf'));
  assert.match(await readFile(join(run.ts, 'tailscaled.log'), 'utf8'), /--no-logs-no-support/);
});

// ---- G3 (pf 50c1d190): a restore killed between its renames, and the station's launch ----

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

test('check and upgrade refuse a Bundle that needs a newer base image (requires.base > level)', async t => {
  const run = await hubRun(t, { nextMutate: payload => { payload.requires.base = 2; }, plan: [
    { do: 'start' }, { do: 'cli', args: ['check'] }, { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'stop' },
  ] });
  const [checked, upgrade] = run.out;
  assert.deepEqual(checked.stdout, { current: '0.3.0-dev.2', latest: '0.3.0-dev.3', upgradable: false, blocked: 'base-required',
    requiredBase: 2, baseLevel: 1 }, run.diagnostics);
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
