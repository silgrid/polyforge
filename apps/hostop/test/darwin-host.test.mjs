import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { darwinServices, darwinUninstallPlatform } from '../darwin.ts';
import { accountPaths, hostPlatform } from '../linux.ts';
import { runUninstall } from '../uninstall.ts';
import { runLifecycle } from '../operations.ts';

const A = '0.3.0-rc.5', B = '0.3.0-rc.6';

// The fake app follows the hold file the way the Mac app's supervisor does; `crashLoop` restarts release B's station every poll.
function macHost(t, kind, { crashLoop = false } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hostop-darwin-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const install = join(home, '.local/lib/polyforge'), hostDir = join(home, '.local/state/polyforge/station/host');
  mkdirSync(join(install, 'releases'), { recursive: true });
  mkdirSync(hostDir, { recursive: true, mode: 0o700 });
  if (kind !== 'install') symlinkSync(`releases/${A}`, join(install, 'current'));
  const hold = join(hostDir, 'hold');
  let restarts = 0;
  const cmd = async (file, args) => {
    assert.equal(file, '/usr/sbin/lsof');
    if (existsSync(hold)) return { code: 1, stdout: '', stderr: '' };
    return { code: 0, stdout: `${args[2] === '-iTCP:8420' ? 7 : crashLoop && readlinkSync(join(install, 'current')) === `releases/${B}` ? 100 + restarts++ : 8}\n`, stderr: '' };
  };
  const account = { name: 'fixture', uid: 1000, home };
  const p = hostPlatform(account, { kind, id: 'op_mac', port: 30143 }, cmd,
    darwinServices(join(home, '.local/state/polyforge/station'), cmd, async () => {}));
  let time = 0, schema = kind === 'install' ? 'absent' : 'old';
  const up = async () => !existsSync(hold);
  Object.assign(p, {
    now: () => time, sleep: async ms => { time += ms; }, preflight: async () => {}, installFiles: async () => {},
    pause: async () => true, resume: async () => { assert(await up()); },
    hasData: () => schema !== 'absent', hasInitKey: () => schema !== 'absent', init: async () => { schema = 'old'; },
    snapshotReady: async () => true, snapshot: async () => {}, schema: async v => schema === 'old' && v === B ? 'pending' : 'current',
    migrate: async () => { schema = 'new'; }, ensureAdmin: async () => {}, restore: async () => { schema = 'old'; },
    pageReady: up, authReady: up, socketReady: up, hubReady: up,
  });
  const state = { id: 'op_mac', kind, from: kind === 'install' ? undefined : A, to: B, step: 'claim', phase: 'running', startedAt: '2026-12-11T09:30:00Z' };
  const run = {
    read: () => ({ ...state }),
    update(patch) { Object.assign(state, patch); return { ...state }; },
    append() {},
    closeRequests() { state.requestsClosed = true; return true; },
    finish() {},
  };
  return { run: () => runLifecycle(run, p, { verifyMs: 20_000 }), current: () => readlinkSync(join(install, 'current')), hold: () => existsSync(hold) };
}

test('a Mac upgrade stops through the hold file, switches current by rename and commits once both listeners are stable', async t => {
  const host = macHost(t, 'upgrade');
  assert.equal(await host.run(), 'committed');
  assert.equal(host.current(), `releases/${B}`);
  assert.equal(host.hold(), false);
});

test('a Mac upgrade whose station keeps restarting rolls back to the previous release', async t => {
  const host = macHost(t, 'upgrade', { crashLoop: true });
  assert.equal(await host.run(), 'rolled-back');
  assert.equal(host.current(), `releases/${A}`);
  assert.equal(host.hold(), false);
});

test('a Mac stop waits for the app to stop both services and times out while one still listens', async () => {
  let polls = 0;
  const services = darwinServices('/Users/fixture', async () => (++polls < 3 ? { code: 0, stdout: '9\n', stderr: '' } : { code: 1, stdout: '', stderr: '' }),
    async () => {});
  await services.stop(30143);
  assert.equal(polls, 4);
  const stuck = darwinServices('/Users/fixture', async () => ({ code: 0, stdout: '9\n', stderr: '' }), async () => {});
  await assert.rejects(stuck.stop(30143), /hostop-app-stop-timeout/);
  assert.equal(await stuck.isActive(30143), true);
});

test('the Mac service watch probes the AIHub listener on the port the host configuration names', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hostop-darwin-')));
  const state = join(home, '.local/state/polyforge/station');
  mkdirSync(join(state, 'host'), { recursive: true });
  writeFileSync(join(state, 'host/host.json'), JSON.stringify({ port: 30143, aihubPort: 8455 }));
  const probes = [];
  const services = darwinServices(state, async (_file, args) => {
    probes.push(args[2]);
    return { code: 1, stdout: '', stderr: '' };
  }, async () => {});
  assert.equal(await services.restartIdentity(30143), null);
  assert.deepEqual(probes, ['-iTCP:8455', '-iTCP:30143']);
  rmSync(home, { recursive: true, force: true });
});

test('a Mac uninstall stops on the page port as recorded, a number or not, and on the default without a configuration', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hostop-darwin-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const account = { name: 'fixture', uid: 1000, home };
  const layout = accountPaths(account);
  const hostJson = join(layout.state, 'host/host.json');
  mkdirSync(join(layout.state, 'host'), { recursive: true });
  const stopped = [];
  const p = darwinUninstallPlatform(account, layout, A, async () => ({ code: 0, stdout: '', stderr: '' }),
    { async stop(port) { stopped.push(port); } });
  for (const text of ['{"port":"30999"}', '{}', 'not json', undefined]) {
    if (text === undefined) rmSync(hostJson); else writeFileSync(hostJson, text);
    await p.stop();
  }
  assert.deepEqual(stopped, ['30999', undefined, 30143, 30143]);
});

test('a Mac install writes the host files with the Mac locale', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hostop-darwin-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, '.local/state/polyforge/station');
  mkdirSync(join(state, 'host'), { recursive: true, mode: 0o700 });
  const none = async () => { throw new Error('no command expected'); };
  const p = hostPlatform({ name: 'fixture', uid: 1000, home }, { kind: 'install', id: 'op_mac', port: 30143 }, none,
    darwinServices(state, none));
  await p.installFiles();
  const env = readFileSync(join(state, 'host/station.env'), 'utf8');
  assert.match(env, /^PF_STATION_PORT=30143$/m);
  assert.match(env, /^PF_STATION_AIHUB_PORT=8420$/m);
  assert.match(env, /^PF_STATION_ORIGIN=http:\/\/127\.0\.0\.1:30143$/m);
  assert.match(env, /^LANG=en_US\.UTF-8$/m);
  assert.match(env, /^POLYFORGE_DATA_DIR=.*\.local\/state\/polyforge\/station\/engine$/m);
  assert.match(env, /^POLYFORGE_CONFIG_DIR=.*\.local\/state\/polyforge\/station\/config$/m);
  assert.equal(readFileSync(join(state, 'host/aihub.env'), 'utf8'), 'PF_AIHUB_LISTEN=127.0.0.1:8420\n');
  assert.equal(readFileSync(join(home, '.local/bin/pf'), 'utf8'),
    `#!/bin/sh\nPOLYFORGE_DATA_DIR='${state}/engine'\nPOLYFORGE_CONFIG_DIR='${state}/config'\n` +
    `export POLYFORGE_DATA_DIR POLYFORGE_CONFIG_DIR\nexec ${home}/.local/lib/polyforge/current/bin/pf "$@"\n`);
});

test('a Mac uninstall stops the app\'s services through the hold file and removes the install and pf entry, never the state', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hostop-darwin-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const account = { name: 'fixture', uid: 1000, home };
  const layout = accountPaths(account);
  mkdirSync(join(layout.install, 'releases', A), { recursive: true });
  mkdirSync(join(layout.state, 'host'), { recursive: true });
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  writeFileSync(layout.entry, '#!/bin/sh\n');
  const calls = [];
  const cmd = async (file, args) => {
    calls.push([file.split('/').pop(), ...args]);
    if (file === '/usr/sbin/lsof') return existsSync(join(layout.state, 'host/hold')) ? { code: 1, stdout: '', stderr: '' } : { code: 0, stdout: '9\n', stderr: '' };
    return { code: 0, stdout: '{"paused":true,"idle":true}', stderr: '' };
  };
  const state = { kind: 'uninstall', from: A, step: 'claim' };
  const run = { read: () => ({ ...state }), update: patch => Object.assign(state, patch), append() {}, closeRequests: () => { state.requestsClosed = true; return true; },
    finish: event => { state.terminal = event.ev; } };
  assert.equal(await runUninstall(run, darwinUninstallPlatform(account, layout, A, cmd, darwinServices(layout.state, cmd, async () => {}))), 'committed');
  assert.equal(state.terminal, 'committed');
  assert(calls.some(([file, ...args]) => file === 'pf' && args.includes('--json') && args.includes('pause')));
  assert.equal(existsSync(layout.install), false);
  assert.equal(existsSync(layout.entry), false);
  assert.equal(existsSync(join(layout.state, 'host/hold')), true);
});

test('a Mac uninstall that deletes the data signs the built-in node out first and tolerates its failure', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hostop-darwin-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const account = { name: 'fixture', uid: 1000, home };
  const layout = accountPaths(account);
  mkdirSync(join(layout.install, 'releases', A), { recursive: true });
  mkdirSync(join(layout.state, 'host'), { recursive: true });
  // The account's own pf keeps its data and config under the home directory through a data-deleting uninstall.
  const share = join(home, '.local/share/polyforge/cells/default/identity.json');
  mkdirSync(join(share, '..'), { recursive: true });
  writeFileSync(share, 'foreign identity');
  const accountConfig = join(home, '.config/polyforge/config.toml');
  mkdirSync(join(accountConfig, '..'), { recursive: true });
  writeFileSync(accountConfig, 'foreign config');
  const calls = [];
  const cmd = async (file, args) => {
    calls.push([file.split('/').pop(), ...args]);
    if (file === '/usr/sbin/lsof') return existsSync(join(layout.state, 'host/hold')) ? { code: 1, stdout: '', stderr: '' } : { code: 0, stdout: '9\n', stderr: '' };
    if (file.endsWith('/tailscale/tailscale')) throw new Error('node down');
    return { code: 0, stdout: '{"paused":true,"idle":true}', stderr: '' };
  };
  const state = { kind: 'uninstall', from: A, step: 'claim' };
  const run = { read: () => ({ ...state }), update: patch => Object.assign(state, patch), append() {}, closeRequests: () => { state.requestsClosed = true; return true; },
    finish: event => { state.terminal = event.ev; } };
  assert.equal(await runUninstall(run, darwinUninstallPlatform(account, layout, A, cmd, darwinServices(layout.state, cmd, async () => {})), { deleteData: true }), 'committed');
  assert.equal(state.terminal, 'committed');
  assert(calls.some(([file, flag]) => file === 'tailscale' && flag === '--socket'));
  assert.equal(existsSync(layout.state), false);
  assert.equal(readFileSync(share, 'utf8'), 'foreign identity');
  assert.equal(readFileSync(accountConfig, 'utf8'), 'foreign config');
});
