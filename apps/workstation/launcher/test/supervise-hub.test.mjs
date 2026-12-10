// carries: apps/workstation/launcher/supervise.mjs
// The resident stage 1 end to end: a temporary image whose bundle.mjs is the stage 0 stand-in (test/stage0.mjs),
// releases that carry this launcher, the fake pf / AIHub / station / tailscaled (one station with its engine, CONTRACT
// 附录 D), a signed channel, all inside a private network and mount namespace (test/driver.mjs, hub-run.mjs). Stage 1
// records a switch and exits 75; the stand-in runs the trial and starts the old release in rollback mode on failure.
// This file: the built-in AIHub, the third supervised component.
import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { commands, hubRun, owner } from './hub-run.mjs';

const issuedKey = 'fixture-issued-key-0123456789';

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
