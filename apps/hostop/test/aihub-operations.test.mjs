import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { configFile } from '@polyforge/settings';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildHostop } from '../build.mjs';
import { runAihubOp } from '../aihub.ts';
import { parseCli } from '../cli.ts';
import { linuxPlatform } from '../linux.ts';
import { OpError, runLifecycle } from '../operations.ts';
import { readHostOpEvents } from '../state.ts';

const version = '0.3.0-rc.5';
const lost = new Error('interrupted');

test('the three AIHub kinds take an operation id and a client; only restore names a snapshot', () => {
  const base = ['--op', 'op_hub', '--client', 'desktop'];
  assert.deepEqual(parseCli(['aihub-restore', ...base, '--snapshot', 'snap-1']),
    { kind: 'aihub-restore', id: 'op_hub', client: 'desktop', resume: false, snapshot: 'snap-1' });
  assert.equal(parseCli(['aihub-clear', ...base, '--resume']).resume, true);
  for (const bad of [['aihub-restore', ...base], ['aihub-restore', ...base, '--snapshot', 'x.partial'], ['aihub-delete', ...base, '--snapshot', 'snap-1'],
    ['aihub-clear', ...base, '--to', version]]) assert.throws(() => parseCli(bad), /hostop-invalid-arguments/);
});

function fixture(kind, snapshot) {
  const state = { id: 'op_hub', kind, from: version, step: 'claim', phase: 'running' };
  const disk = { hold: false, hub: true, station: true, paused: false, time: 0, store: 'live', snapshots: new Set(['snap-1']) };
  const journal = [], calls = [];
  let dead = false;
  const run = {
    read() { if (dead) throw lost; return { ...state }; },
    update(patch) { this.read(); Object.assign(state, patch); return this.read(); },
    append(event) { this.read(); journal.push(event); },
    closeRequests(expected) {
      if (this.read().request !== expected) return false;
      state.requestsClosed = true;
      return true;
    },
    finish(event) { this.append(event); },
  };
  const platform = {
    now: () => disk.time,
    sleep: async ms => { disk.time += ms; },
    hold: async enabled => { disk.hold = enabled; },
    isActive: async () => disk.station,
    pause: async () => { disk.paused = true; calls.push('pause'); return true; },
    resume: async () => { disk.paused = false; calls.push('resume'); },
    hubReady: async () => disk.hub,
    snapshotReady: async name => disk.snapshots.has(name),
    stopHub: async () => { assert.equal(disk.hold, true); disk.hub = false; calls.push('stop'); },
    startHub: async () => { assert.equal(disk.hold, false); disk.hub = true; calls.push('start'); },
    restoreSnapshot: async (v, name) => { assert.equal(v, version); assert.equal(disk.hub, false); disk.store = name; calls.push('restore'); },
    deleteStore: async () => { assert.equal(disk.hub, false); disk.store = 'empty'; calls.push('delete'); },
    clearQuarantine: async () => { assert.equal(disk.hub, false); calls.push('clear'); },
  };
  const exec = () => runAihubOp(run, platform, { snapshot, readyMs: 3_000 });
  return { state, disk, journal, calls, platform, exec, kill: () => { dead = true; throw lost; }, revive: () => { dead = false; } };
}

test('each kind pauses, holds and stops only the hub, applies, restarts it, waits for it and resumes', async () => {
  for (const [kind, action, snapshot] of [['aihub-restore', 'restore', 'snap-1'], ['aihub-delete', 'delete'], ['aihub-clear', 'clear']]) {
    const f = fixture(kind, snapshot);
    assert.equal(await f.exec(), 'committed');
    assert.deepEqual(f.calls, ['pause', 'stop', action, 'start', 'resume']);
    assert.equal(f.disk.hold, false);
    assert.equal(f.journal.at(-1).ev, 'committed');
  }
});

test('a missing snapshot fails before the pause and leaves the host as it was', async () => {
  const f = fixture('aihub-restore', 'gone');
  assert.equal(await f.exec(), 'failed');
  assert.deepEqual(f.calls, []);
  assert.equal(f.state.phase, 'running');
  assert.equal(f.journal.at(-1).code, 'aihub-snapshot-missing');
});

test('a failure after the stop keeps the hub held; retrying the same operation continues at that step', async () => {
  const f = fixture('aihub-delete');
  f.platform.deleteStore = async () => { throw new Error('disk'); };
  assert.equal(await f.exec(), 'failed');
  assert.equal(f.state.phase, 'stuck');
  assert.equal(f.state.step, 'aihub-apply');
  assert.equal(f.disk.hold, true);
  assert.equal(f.disk.hub, false);
  f.platform.deleteStore = async () => { f.calls.push('delete'); };
  assert.equal(await f.exec(), 'committed');
  assert.deepEqual(f.calls, ['pause', 'stop', 'delete', 'start', 'resume']);
  assert.equal(f.state.phase, 'running');
});

test('a killed owner after the change resumes without applying it again', async () => {
  const f = fixture('aihub-restore', 'snap-1');
  const restore = f.platform.restoreSnapshot;
  f.platform.restoreSnapshot = async (...args) => { await restore(...args); f.kill(); };
  await assert.rejects(f.exec(), /interrupted/);
  f.revive();
  f.platform.restoreSnapshot = restore;
  f.journal.length = 0;
  f.state.step = 'aihub-start';
  assert.equal(await f.exec(), 'committed');
  assert.deepEqual(f.calls, ['pause', 'stop', 'restore', 'start', 'resume']);
});

test('cancel during the pause resumes the host without stopping the hub; a stopped station is not paused', async () => {
  const c = fixture('aihub-clear');
  c.state.request = 'cancel';
  c.platform.pause = async () => { c.calls.push('pause'); return false; };
  assert.equal(await c.exec(), 'rolled-back');
  assert.deepEqual(c.calls, ['pause', 'resume']);
  const s = fixture('aihub-clear');
  s.disk.station = false;
  assert.equal(await s.exec(), 'committed');
  assert.deepEqual(s.calls, ['stop', 'clear', 'start']);
});

test('an AIHub operation whose pause fails gives the work back', async () => {
  for (const resumeFails of [false, true]) {
    const f = fixture('aihub-clear'), { resume } = f.platform;
    let asked = 0;
    f.platform.pause = async () => {
      f.disk.paused = true;
      if (++asked === 2) throw new OpError('hostop-pause-failed');
      return false;
    };
    if (resumeFails) f.platform.resume = async () => { await resume(); throw new OpError('hostop-resume-failed'); };
    assert.equal(await f.exec(), 'failed');
    assert.equal(asked, 2);
    assert.deepEqual(f.calls, ['resume']);
    assert.equal(f.disk.paused, false);
    assert.deepEqual([f.journal.at(-1).ev, f.journal.at(-1).code], ['failed', 'hostop-pause-failed']);
    assert.equal(f.state.phase, 'running');
  }
});

test('the Linux store changes: delete moves data and snapshots into one entry for the same administrator, restore and clear are replay-safe', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hostop-aihub-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const aihub = join(home, '.local/state/polyforge/station/aihub'), data = join(aihub, 'data');
  const save = (path, text) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };
  save(join(data, 'aihub.db'), 'old');
  save(join(aihub, 'snapshots/snap-1/manifest.json'), '{}');
  const path = join(home, '.local/state/polyforge/station/config/config.toml');
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const file = configFile(path), section = { hub: 'default' };
  await file.update(section, { server: 'http://localhost', user_id: 'usr_kept', api_key: 'prior' }, file.read(section));
  const other = { hub: 'remote' };
  await file.update(other, { server: 'https://example.invalid', user_id: 'usr_other' }, file.read(other));
  const calls = [];
  let migrations = 0;
  const cmd = async (file, args, _home, _timeout, input) => {
    assert.equal(input, undefined);
    calls.push(args.slice(0, 2).join(' '));
    if (args[0] === 'aihub' && args[1] === 'migrate') {
      migrations++;
      if (migrations === 1) return { code: 1, stdout: '', stderr: 'migrate failed' };
      save(join(data, 'aihub.db'), 'migrated');
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'aihub' && args[1] === 'init') {
      assert.equal(args[args.indexOf('--user-id') + 1], 'usr_kept');
      save(join(data, 'aihub.db'), 'new');
      writeFileSync(args[args.indexOf('--key-out') + 1], `key-${calls.length}\n`);
      return { code: 0, stdout: 'created usr_kept\n', stderr: '' };
    }
    if (args[0] === 'aihub' && args[1] === 'restore') {
      save(join(args[args.indexOf('--aside') + 1], 'aihub.db'), 'replaced');
      save(join(data, 'aihub.db'), 'restored');
      return { code: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected command ${file} ${args.join(' ')}`);
  };
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { kind: 'aihub-delete', id: 'op_hub' }, cmd);
  await p.deleteStore(version);
  assert.deepEqual(file.read(section).value, { server: 'http://127.0.0.1:8420', user_id: 'usr_kept' });
  assert.match(readFileSync(path, 'utf8'), /key-1/);
  const entry = join(aihub, 'quarantine/op_hub-deleted');
  assert.deepEqual(readdirSync(entry).sort(), ['data', 'snapshots']);
  assert.equal(readFileSync(join(entry, 'data/aihub.db'), 'utf8'), 'old');
  assert.equal(readFileSync(join(data, 'aihub.db'), 'utf8'), 'new');
  assert.equal(existsSync(join(aihub, 'snapshots')), false);
  await p.deleteStore(version);
  assert.equal(readFileSync(join(entry, 'data/aihub.db'), 'utf8'), 'old');
  assert.equal(calls.filter(call => call === 'aihub init').length, 2);
  assert.deepEqual(file.read(section).value, { server: 'http://127.0.0.1:8420', user_id: 'usr_kept' });
  assert.deepEqual(file.read(other).value, { server: 'https://example.invalid', user_id: 'usr_other' });
  assert.match(readFileSync(path, 'utf8'), /key-2/);
  assert.doesNotMatch(readFileSync(path, 'utf8'), /prior|key-1/);

  const r = linuxPlatform({ name: 'fixture', uid: 1000, home }, { kind: 'aihub-restore', id: 'op_restore' }, cmd);
  await assert.rejects(() => r.restoreSnapshot(version, 'snap-1'), /aihub-migrate-failed/);
  assert.equal(calls.filter(call => call === 'aihub restore').length, 1);
  assert.equal(readFileSync(join(data, 'aihub.db'), 'utf8'), 'restored');
  await r.restoreSnapshot(version, 'snap-1');
  assert.equal(calls.filter(call => call === 'aihub restore').length, 1);
  assert.equal(readFileSync(join(data, 'aihub.db'), 'utf8'), 'migrated');

  await p.clearQuarantine();
  await p.clearQuarantine();
  assert.equal(existsSync(join(aihub, 'quarantine')), false);
  assert.equal(readFileSync(join(data, 'aihub.db'), 'utf8'), 'migrated');
});

test('on the Mac the hub stops and starts through the app supervised services', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hostop-aihub-mac-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const seen = [];
  let polls = 0;
  const app = { lang: 'en_US.UTF-8', start: async () => {}, restartIdentity: async () => null,
    stop: async port => { seen.push(`stop:${port}`); }, isActive: async () => ++polls > 2 };
  const cmd = async file => { throw new Error(`unexpected command ${file}`); };
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { kind: 'aihub-clear', id: 'op_hub' }, cmd, app);
  await p.stopHub();
  await p.startHub();
  assert.deepEqual(seen, ['stop:30141']);
  assert.equal(polls, 3);
});

test('an install that took over a stuck operation restores the inherited snapshot when the store is too new', async () => {
  const state = { id: 'op_takeover', kind: 'install', from: '0.3.0-rc.6', to: version, step: 'claim', phase: 'running',
    snapshot: 'inherited', startedAt: '2026-12-11T09:30:00Z' };
  const disk = { version: '0.3.0-rc.6', schema: 'new', active: false, hold: true, time: 0 };
  const calls = [];
  const run = {
    read: () => ({ ...state }), update(patch) { Object.assign(state, patch); return { ...state }; }, append() {},
    closeRequests: () => true, finish(event) { calls.push(event.ev); },
  };
  const yes = async () => disk.active;
  const p = {
    now: () => disk.time, sleep: async ms => { disk.time += ms; }, preflight: async () => {}, installFiles: async () => {},
    current: () => disk.version, hold: async enabled => { disk.hold = enabled; }, stop: async () => { disk.active = false; },
    start: async () => { disk.active = true; }, select: async v => { disk.version = v; }, isActive: async () => disk.active,
    pause: async () => true, resume: async () => { calls.push('resume'); }, hasData: () => true, init: async () => { calls.push('init'); },
    snapshotReady: async name => name === 'inherited', snapshot: async () => { calls.push('snapshot'); },
    schema: async () => disk.schema === 'new' ? 'newer' : 'current', migrate: async () => { calls.push('migrate'); },
    ensureAdmin: async () => { calls.push('ensureAdmin'); },
    restore: async (_v, name, purpose) => { calls.push(`restore:${name}:${purpose}`); disk.schema = 'old'; },
    finishInterruptedRestore: async () => {}, pageReady: yes, authReady: yes, socketReady: yes, hubReady: yes,
    restartIdentity: async () => disk.active ? 'services' : null, recordPrevious: async () => {}, dropOlder: () => {},
  };
  assert.equal(await runLifecycle(run, p, { verifyMs: 6_000 }), 'committed');
  assert.deepEqual(calls, ['restore:inherited:manual', 'ensureAdmin', 'resume', 'committed']);
  assert.equal(disk.version, version);
});

const asLinux = { skip: process.platform !== 'linux' };

test('the CLI lets a new install take over a stuck operation and runs an AIHub kind with the current bundle', asLinux, async t => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'hostop-takeover-')));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const install = join(scratch, 'installation'), state = join(scratch, 'station'), host = join(state, 'host');
  const release = join(install, 'releases', version), node = join(release, 'runtime/bin/node'), script = join(release, 'hostop/hostop.mjs');
  mkdirSync(join(release, 'runtime/bin'), { recursive: true });
  mkdirSync(join(host, 'ops'), { recursive: true });
  copyFileSync(process.execPath, node, constants.COPYFILE_FICLONE);
  writeFileSync(join(release, '.release.json'), JSON.stringify({ version, source: { type: 'channel', sha256: 'a'.repeat(64) } }));
  // A rollback that failed for good on another boot: its owner is gone and its record stays active.
  writeFileSync(join(host, 'host-op.json'), JSON.stringify({ v: 1, id: 'op_stuck', kind: 'rollback', cmd: ['x'], client: 'old', from: '0.3.0-rc.6',
    to: version, pid: 1, pidStart: '1', bootId: 'another-boot', phase: 'stuck', step: 'undo-stop', touched: true, snapshot: 'snap-A',
    created: [], startedAt: '2026-12-11T09:30:00Z', attempt: 1 }));
  writeFileSync(join(host, 'ops/op_stuck.jsonl'), `${JSON.stringify({ t: 'x', attempt: 1, step: 'undo-stop', ev: 'failed', code: 'disk' })}\n`);
  const source = name => fileURLToPath(new URL(`../${name}`, import.meta.url));
  await buildHostop(script, [{ name: 'fixture-only', setup(builder) {
      builder.onResolve({ filter: /^\.\/(linux|operations|aihub)\.ts$/ }, ({ path }) => ({ path, namespace: 'fixture' }));
      builder.onLoad({ filter: /./, namespace: 'fixture' }, ({ path }) => ({ resolveDir: scratch, contents: path === './linux.ts' ? `
        export * from ${JSON.stringify(source('linux.ts'))};
        export const nssAccount = async () => ({ uid: process.getuid() });
        export const accountPaths = () => (${JSON.stringify({ install, state })});
        export const linuxPlatform = () => ({ current: () => ${JSON.stringify(version)} });
      ` : path === './operations.ts' ? `
        export * from ${JSON.stringify(source('operations.ts'))};
        export async function runLifecycle(run) {
          if (run.read().snapshot !== 'snap-A') throw new Error('snapshot not inherited');
          run.finish({ ev: 'committed' });
          return 'committed';
        }
      ` : `
        export async function runAihubOp(run, _p, opts) {
          if (run.read().from !== ${JSON.stringify(version)} || opts.snapshot !== 'snap-1') throw new Error('unexpected aihub operation');
          run.finish({ ev: 'committed' });
          return 'committed';
        }
      ` }));
    } }]);
  const cli = (...args) => spawnSync(node, [script, ...args, '--client', 'fixture'], { cwd: scratch, encoding: 'utf8', timeout: 8_000,
    env: { HOME: scratch, PATH: '/usr/bin:/bin' } });
  const installed = cli('install', '--op', 'op_new', '--to', version);
  assert.deepEqual([installed.status, installed.stderr], [0, '']);
  assert.equal(readHostOpEvents(host, 'op_new').at(-1).ev, 'committed');
  assert.equal(JSON.parse(readFileSync(join(host, 'host-op.last.json'), 'utf8')).snapshot, 'snap-A');
  const restored = cli('aihub-restore', '--op', 'op_restore', '--snapshot', 'snap-1');
  assert.deepEqual([restored.status, restored.stderr], [0, '']);
  assert.equal(readHostOpEvents(host, 'op_restore').at(-1).ev, 'committed');
});
