import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { linuxPlatform, versionName } from '../linux.ts';
import { runLifecycle } from '../operations.ts';
import { claimHostOp, readHostOp } from '../state.ts';

const A = '0.3.0-rc.5', B = '0.3.0-rc.6';
const lost = new Error('interrupted');
function fixture(kind = 'upgrade', from = A, to = B) {
  const state = { id: 'op_test', kind, from, to, step: 'claim', phase: 'running', startedAt: '2026-12-11T09:30:00Z' };
  const disk = { version: from, schema: from ? 'old' : 'absent', active: !!from, hold: false, paused: false, time: 0 };
  const journal = [], calls = [], snapshots = new Map(), dropped = [];
  let dead = false;
  const run = {
    read() { if (dead) throw lost; return { ...state }; },
    update(patch) { this.read(); Object.assign(state, patch); journal.push({ ...patch }); return this.read(); },
    append(event) { this.read(); journal.push(event); },
    closeRequests(expected) {
      if (this.read().request !== expected) return false;
      Object.assign(state, { requestsClosed: true });
      return true;
    },
    finish(event) { this.append(event); },
  };
  const platform = {
    now: () => disk.time,
    sleep: async ms => { disk.time += ms; },
    preflight: async () => {},
    installFiles: async () => {},
    current: () => disk.version,
    hold: async enabled => { disk.hold = enabled; },
    stop: async () => { assert.equal(disk.hold, true); disk.active = false; calls.push('stop'); },
    start: async () => { assert.equal(disk.hold, false); disk.active = true; disk.paused = true; calls.push('start'); },
    select: async version => { assert.equal(disk.active, false); disk.version = version; },
    isActive: async () => disk.active,
    pause: async () => { disk.paused = true; calls.push('pause'); return true; },
    resume: async () => { assert(disk.active); disk.paused = false; calls.push('resume'); },
    hasData: () => disk.schema !== 'absent',
    init: async () => { disk.schema = 'old'; calls.push('init'); },
    snapshotReady: async name => snapshots.has(name),
    snapshot: async (v, name) => { assert.equal(v, from || to); assert.equal(disk.active, false); snapshots.set(name, disk.schema); calls.push('snapshot'); },
    schema: async version => disk.schema === 'new' && version === A ? 'newer' : disk.schema === 'old' && version === B ? 'pending' : 'current',
    migrate: async () => { assert.equal(state.touched, true); assert.equal(disk.active, false); disk.schema = 'new'; calls.push('migrate'); },
    ensureAdmin: async () => { assert.equal(disk.active, false); calls.push('ensureAdmin'); },
    restore: async (_v, name, purpose) => { assert.equal(disk.active, false); assert(snapshots.has(name)); disk.schema = snapshots.get(name); calls.push(`restore:${purpose}`); },
    finishInterruptedRestore: async () => {},
    pageReady: async () => disk.active,
    authReady: async () => disk.active,
    socketReady: async version => disk.active && version === disk.version,
    hubReady: async () => disk.active,
    restartIdentity: async () => disk.active ? 'services:0' : null,
    recordPrevious: async () => {},
    dropPrepared: version => { dropped.push(version); },
    dropOlder: () => {},
  };
  const exec = (snapshot) => runLifecycle(run, platform, { rollbackSnapshot: snapshot, verifyMs: 6_000 });
  return { state, disk, journal, calls, snapshots, dropped, platform, exec, interrupt: () => { dead = true; throw lost; }, reacquire: () => { dead = false; } };
}

test('first install initializes and resumes only after four positive probes plus five stable seconds', async () => {
  const f = fixture('install', '', B);
  const probes = new Set();
  for (const key of ['pageReady', 'authReady', 'socketReady', 'hubReady']) {
    const normal = f.platform[key];
    f.platform[key] = async (...args) => { assert.equal(f.disk.paused, true); probes.add(key); return normal(...args); };
  }
  assert.equal(await f.exec(), 'committed');
  assert.equal(probes.size, 4);
  assert(f.disk.time >= 5_000);
  assert.deepEqual(f.calls, ['stop', 'init', 'start', 'resume']);
});

test('a failed auth probe rolls back the candidate and restores data before resuming', async () => {
  const f = fixture();
  f.platform.authReady = async () => f.disk.version === A;
  assert.equal(await f.exec(), 'rolled-back');
  assert.equal(f.disk.version, A);
  assert.equal(f.disk.schema, 'old');
  assert.equal(f.calls.filter(x => x === 'resume').length, 1);
  assert(f.calls.indexOf('snapshot') < f.calls.indexOf('migrate'));
  assert(f.calls.indexOf('restore:automatic') < f.calls.indexOf('resume'));
});

test('a first install that fails verification tears down what it started; a rerun installs again', async () => {
  const f = fixture('install', '', B);
  f.platform.authReady = async () => false;
  assert.equal(await f.exec(), 'failed');
  // The services the failed install started are stopped, not left running for the operator.
  assert.equal(f.disk.active, false);
  assert.equal(f.disk.hold, true);
  assert.deepEqual(f.calls.filter(x => x === 'stop'), ['stop', 'stop']);
  assert.equal(f.calls.includes('disable'), false);
  assert.equal(f.state.phase, 'stuck');
  // A rerun starts from the install files, starts the services again, and commits.
  assert.equal(f.state.step, 'host-files');
  f.platform.authReady = async () => true;
  assert.equal(await f.exec(), 'committed');
  assert.equal(f.calls.filter(x => x === 'init').length, 1);
});

test('a new install takes over the record a failed one left stuck, finishes and keeps the data', async t => {
  const hostDir = mkdtempSync(join(tmpdir(), 'hostop-takeover-'));
  t.after(() => rmSync(hostDir, { recursive: true, force: true }));
  const f = fixture('install', A, B);
  const install = id => {
    const claimed = claimHostOp(hostDir, { id, kind: 'install', cmd: [], client: 'mac-app', from: A, to: B });
    assert.equal(claimed.status, 'started');
    return runLifecycle(claimed.run, f.platform, { verifyMs: 6_000 });
  };
  // The store already has the new schema: only an install that keeps it finds it again.
  f.disk.schema = 'new';
  f.platform.authReady = async () => false;
  assert.equal(await install('op_first'), 'failed');
  const stuck = readHostOp(hostDir);
  assert.equal(stuck.phase, 'stuck');
  // The process that ran it is gone.
  writeFileSync(join(hostDir, 'host-op.json'), JSON.stringify({ ...stuck, bootId: 'another-boot' }));
  assert.equal(claimHostOp(hostDir, { id: 'op_upgrade', kind: 'upgrade', cmd: [], client: 'mac-app', from: A, to: B }).status, 'blocked');
  f.platform.authReady = async () => f.disk.active;
  f.platform.pause = async () => assert.fail('a stopped host is not paused');
  assert.equal(await install('op_second'), 'committed');
  assert.equal(readHostOp(hostDir), null);
  assert.equal(f.disk.version, B);
  assert.equal(f.disk.active, true);
  assert.equal(f.disk.schema, 'new');
  assert.equal(f.calls.includes('init'), false);
});

test('an upgrade of a host that is not running skips the pause and finishes; its cancel changes nothing', async () => {
  const f = fixture();
  f.disk.active = false;
  f.platform.pause = async () => assert.fail('a stopped host is not paused');
  assert.equal(await f.exec(), 'committed');
  assert.equal(f.disk.version, B);
  const c = fixture();
  c.disk.active = false;
  c.state.request = 'cancel';
  assert.equal(await c.exec(), 'rolled-back');
  assert.deepEqual(c.calls, []);
});

test('a readiness timeout carries the station engine refusal the station log reported', async () => {
  const f = fixture('install', '', B);
  f.platform.socketReady = async () => false;
  f.platform.stationIssue = async () => 'pf daemon: refusing to start: another station is listening on the default socket';
  assert.equal(await f.exec(), 'failed');
  const waits = f.journal.filter(x => x.ev === 'wait');
  assert.equal(waits.at(-1)?.detail, 'pf daemon: refusing to start: another station is listening on the default socket');
  assert.ok(waits.length >= 2 && waits[0]?.detail?.startsWith('page='));
  // Without a station line of its own the timeout reports the probes alone.
  const quiet = fixture('install', '', B);
  quiet.platform.socketReady = async () => false;
  assert.equal(await quiet.exec(), 'failed');
  assert.ok(quiet.journal.filter(x => x.ev === 'wait').at(-1)?.detail?.startsWith('page='));
});

test('a dead owner after migrate resumes without repeating completed snapshot or migration', async () => {
  const f = fixture();
  const migrate = f.platform.migrate;
  f.platform.migrate = async () => { await migrate(); f.interrupt(); };
  await assert.rejects(f.exec(), /interrupted/);
  assert.equal(f.state.touched, true);
  assert.equal(f.disk.hold, true);
  f.reacquire();
  assert.equal(await f.exec(), 'committed');
  assert.equal(f.calls.filter(x => x === 'snapshot').length, 1);
  assert.equal(f.calls.filter(x => x === 'migrate').length, 1);
  assert.equal(f.disk.version, B);
});

test('interruption during automatic restore resumes at the rollback cursor and never runs the candidate again', async () => {
  const f = fixture();
  f.platform.socketReady = async () => f.disk.version === A;
  const restore = f.platform.restore;
  f.platform.restore = async (...args) => { await restore(...args); f.interrupt(); };
  await assert.rejects(f.exec(), /interrupted/);
  assert.equal(f.state.phase, 'rolling-back');
  assert.equal(f.disk.hold, true);
  f.reacquire();
  f.platform.restore = restore;
  assert.equal(await f.exec(), 'rolled-back');
  assert.equal(f.calls.filter(x => x === 'migrate').length, 1);
  assert.equal(f.disk.version, A);
});

test('a recovery killed while it stops the failed host is still resumed, never left stuck without an end', async () => {
  const f = fixture();
  let up = false;
  f.platform.authReady = async () => up && f.disk.active;
  const stop = f.platform.stop;
  let stops = 0;
  // The upgrade's own stop, the rollback's, then the one after the old version failed as well.
  f.platform.stop = async () => { await stop(); if (++stops === 3) f.interrupt(); };
  await assert.rejects(f.exec(), /interrupted/);
  assert.equal(stops, 3);
  assert.deepEqual([f.state.phase, f.state.step], ['rolling-back', 'undo-start']);
  f.reacquire();
  up = true;
  assert.equal(await f.exec(), 'rolled-back');
  assert.equal(f.disk.version, A);
  assert.equal(f.disk.active, true);
});

test('manual rollback preflights the snapshot and only replaces data on a newer-schema refusal', async () => {
  const missing = fixture('rollback', B, A);
  assert.equal(await missing.exec('prior'), 'failed');
  assert.deepEqual(missing.calls, []);
  for (const schema of ['old', 'new']) {
    const f = fixture('rollback', B, A);
    f.disk.schema = schema;
    f.snapshots.set('prior', 'old');
    assert.equal(await f.exec('prior'), 'committed');
    assert.equal(f.disk.version, A);
    assert.equal(f.disk.schema, 'old');
    assert.equal(f.calls.includes('restore:manual'), schema === 'new');
  }
});

test('a service restart resets the stability window; cancel never stops the old host', async () => {
  const f = fixture();
  f.platform.restartIdentity = async () => f.disk.active ? (f.disk.time < 2_000 ? 'a' : 'b') : null;
  assert.equal(await f.exec(), 'rolled-back');
  assert(f.journal.some(x => x.step === 'undo-stop'));
  assert(f.disk.time >= 11_000);
  assert.equal(f.calls.filter(x => x === 'resume').length, 1);
  const c = fixture();
  c.state.request = 'cancel';
  assert.equal(await c.exec(), 'rolled-back');
  assert.deepEqual(c.calls, ['pause', 'resume']);
});

test('a committed install or upgrade drops the prepared record of its version; a rollback leaves it', async t => {
  for (const [kind, from, expected] of [['install', '', [B]], ['upgrade', A, [B]]]) {
    const f = fixture(kind, from, B);
    assert.equal(await f.exec(), 'committed');
    assert.deepEqual(f.dropped, expected);
  }
  const failed = fixture();
  failed.platform.authReady = async () => failed.disk.version === A;
  assert.equal(await failed.exec(), 'rolled-back');
  assert.deepEqual(failed.dropped, []);

  const home = mkdtempSync(join(tmpdir(), 'hostop-prepared-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const host = join(home, '.local/state/polyforge/station/host'), record = join(host, 'prepared.json');
  mkdirSync(host, { recursive: true });
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_prepared', kind: 'upgrade' }, async () => assert.fail('no command'));
  writeFileSync(record, JSON.stringify({ v: 1, version: '0.3.0-rc.7', source: { type: 'channel', sha256: 'a'.repeat(64) } }));
  p.dropPrepared(B);
  assert.equal(existsSync(record), true);
  writeFileSync(record, JSON.stringify({ v: 1, version: B, source: { type: 'channel', sha256: 'a'.repeat(64) } }));
  p.dropPrepared(B);
  assert.equal(existsSync(record), false);
  p.dropPrepared(B);
});

test('a committed operation deletes the versions older than the previous one and no snapshot; one that rolled back deletes nothing', async t => {
  const committed = fixture();
  let cleaned = 0;
  committed.platform.dropOlder = () => { cleaned++; };
  assert.equal(await committed.exec(), 'committed');
  assert.equal(cleaned, 1);

  const rolledBack = fixture();
  rolledBack.platform.authReady = async () => rolledBack.disk.version === A;
  cleaned = 0;
  rolledBack.platform.dropOlder = () => { cleaned++; };
  assert.equal(await rolledBack.exec(), 'rolled-back');
  assert.equal(cleaned, 0);

  const home = mkdtempSync(join(tmpdir(), 'hostop-older-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const install = join(home, '.local/lib/polyforge'), state = join(home, '.local/state/polyforge/station');
  const releases = join(install, 'releases'), dl = join(releases, '.dl'), host = join(state, 'host');
  const dev = n => `0.3.0-dev.20261226.${n}`;
  for (const version of ['0.3.0-rc.5', dev(9), dev(10), dev(11), dev(12)]) mkdirSync(join(releases, version), { recursive: true });
  mkdirSync(join(releases, `${dev(12)}.partial`), { recursive: true });
  mkdirSync(dl, { recursive: true });
  for (const n of [9, 10, 11, 12]) for (const ext of ['tar', 'lock', 'status']) writeFileSync(join(dl, `${dev(n)}.${ext}`), '');
  const snapshotRoot = join(state, 'aihub', 'snapshots');
  for (const name of ['snap-a', 'snap-b', 'snap-c']) mkdirSync(join(snapshotRoot, name), { recursive: true });
  symlinkSync(`releases/${dev(11)}`, join(install, 'current'));
  mkdirSync(host, { recursive: true });
  writeFileSync(join(host, 'previous.json'), JSON.stringify({ version: dev(10), current: dev(11), snapshot: 'snap-b' }));
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_older', kind: 'upgrade' }, async () => assert.fail('no command'));

  p.dropOlder();
  assert.deepEqual(readdirSync(releases).sort(), ['.dl', dev(10), dev(11), dev(12), `${dev(12)}.partial`].sort());
  assert.deepEqual(readdirSync(dl).sort(), [
    `${dev(10)}.lock`, `${dev(10)}.status`, `${dev(11)}.lock`, `${dev(11)}.status`,
    `${dev(12)}.lock`, `${dev(12)}.status`, `${dev(12)}.tar`,
  ].sort());
  assert.deepEqual(readdirSync(snapshotRoot).sort(), ['snap-a', 'snap-b', 'snap-c']);

  rmSync(join(host, 'previous.json'));
  mkdirSync(join(releases, dev(8)), { recursive: true });
  for (const ext of ['tar', 'lock', 'status']) writeFileSync(join(dl, `${dev(8)}.${ext}`), '');
  const releasesBefore = readdirSync(releases).sort(), dlBefore = readdirSync(dl).sort();
  p.dropOlder();
  assert.deepEqual(readdirSync(releases).sort(), releasesBefore);
  assert.deepEqual(readdirSync(dl).sort(), dlBefore);

  rmSync(join(install, 'current'));
  symlinkSync(`releases/${dev(10)}`, join(install, 'current'));
  writeFileSync(join(host, 'previous.json'), JSON.stringify({ version: dev(11), current: dev(10), snapshot: 'snap-b' }));
  mkdirSync(join(releases, dev(7)), { recursive: true });
  p.dropOlder();
  assert.equal(existsSync(join(releases, dev(10))), true);
  assert.equal(existsSync(join(releases, dev(11))), true);
  assert.equal(existsSync(join(releases, dev(7))), false);
  assert.equal(existsSync(join(releases, dev(8))), false);
});

test('upgrades ensure the built-in AIHub administrator on current, migrated and takeover-restored stores; rollback and fresh install skip it', async () => {
  const current = fixture();
  current.disk.schema = 'new';
  assert.equal(await current.exec(), 'committed');
  assert.equal(current.calls.filter(x => x === 'ensureAdmin').length, 1);
  assert.equal(current.calls.includes('migrate'), false);

  const migrated = fixture();
  assert.equal(await migrated.exec(), 'committed');
  assert.equal(migrated.calls.filter(x => x === 'ensureAdmin').length, 1);
  assert(migrated.calls.indexOf('migrate') < migrated.calls.indexOf('ensureAdmin'));

  const takeover = fixture('install', '0.3.0-rc.6', B);
  takeover.state.snapshot = 'inherited';
  takeover.disk.schema = 'new';
  takeover.snapshots.set('inherited', 'current');
  const baseSchema = takeover.platform.schema;
  takeover.platform.schema = async version => takeover.disk.schema === 'new' ? 'newer' : baseSchema(version);
  assert.equal(await takeover.exec(), 'committed');
  assert(takeover.calls.includes('restore:manual'));
  assert(takeover.calls.indexOf('restore:manual') < takeover.calls.indexOf('ensureAdmin'));

  const rollback = fixture('rollback', B, A);
  rollback.disk.schema = 'new';
  rollback.snapshots.set('prior', 'old');
  assert.equal(await rollback.exec('prior'), 'committed');
  assert.equal(rollback.calls.includes('ensureAdmin'), false);

  const fresh = fixture('install', '', B);
  assert.equal(await fresh.exec(), 'committed');
  assert.equal(fresh.calls.filter(x => x === 'init').length, 1);
  assert.equal(fresh.calls.includes('ensureAdmin'), false);
});

test('a failed ensure-admin fails the upgrade and rolls back', async () => {
  const f = fixture();
  f.disk.schema = 'new';
  f.platform.ensureAdmin = async () => { f.calls.push('ensureAdmin'); throw new Error('aihub-init-failed'); };
  assert.equal(await f.exec(), 'rolled-back');
  assert(f.calls.includes('ensureAdmin'));
  assert(f.calls.includes('restore:automatic'));
  assert.equal(f.disk.version, A);
});

test('a release directory is named by a release version: SemVer, no leading zeros, at most 64 characters', () => {
  const vectors = JSON.parse(readFileSync(new URL('../../../conformance/tables/release-versions.json', import.meta.url), 'utf8'));
  // X.dev.N is no SemVer version, so no host package carries it.
  for (const [version] of vectors.ordered) assert.equal(versionName(version), !/^\d+\.\d+\.\d+\.dev\./.test(version), version);
  for (const version of ['00.3.0', '0.03.0', '0.3.00', '0.3.0+build.1', 'v0.3.0', '0.3', '0.3.0\n', `0.3.0-rc.${'1'.repeat(56)}`]) {
    assert.equal(versionName(version), false, version);
  }
  assert.equal(versionName('0.3.0-dev.20261211.1'), true);
});
