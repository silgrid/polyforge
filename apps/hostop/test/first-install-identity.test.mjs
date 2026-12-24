import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { configFile } from '@polyforge/settings';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { linuxPlatform, pfWrapper } from '../linux.ts';

const version = '0.3.0-rc.5';

test('a first install signs the default hub in to the new built-in AIHub in a private configuration', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hostop-identity-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const pf = `${home}/.local/lib/polyforge/releases/${version}/bin/pf`;
  const calls = [];
  const key = 'ab'.repeat(24);
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_identity', kind: 'install', address: '192.0.2.10:8443' }, async (file, args, cwd, _timeout, input) => {
    assert.equal(file, pf);
    assert.equal(cwd, home);
    calls.push([...args, ...(input ? [`<stdin ${input === `${key}\n` ? 'key' : input}>`] : [])]);
    if (args[1] === 'init') {
      writeFileSync(args[args.indexOf('--key-out') + 1], `${key}\n`, { mode: 0o600 });
      return { code: 0, stdout: 'aihub init: created the user usr_Fixture1 (writer) and the project workstation; the key is in … (0600)\n', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  });
  await p.init(version);
  const state = `${home}/.local/state/polyforge/station/aihub`;
  // The pf call carries the host's own config and socket: the state directory's, never the account's.
  // The aihub subcommand stays bare: bin/pf hands it to the AIHub binary before any CLI dispatch.
  assert.deepEqual(calls, [
    ['aihub', 'init', '--data-dir', `${state}/data`, '--role', 'admin', '--key-out', `${state}/hostop-init.key`],
  ]);
  const path = join(home, '.local/state/polyforge/station/config/config.toml');
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(readFileSync(path, 'utf8').includes(key));
  assert.deepEqual(configFile(path).read().hub.default, { server: 'http://127.0.0.1:8420', user_id: 'usr_Fixture1' });
  assert.equal(calls.flat().includes(key), false);
  assert.equal(existsSync(`${state}/hostop-init.key`), false);
});

test('ensuring the built-in AIHub administrator calls init with role admin only', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hostop-ensure-admin-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_ensure', kind: 'upgrade' }, async (_file, args, cwd) => {
    assert.equal(cwd, home);
    calls.push([...args]);
    return { code: 0, stdout: 'aihub init: ensured role admin for workstation@polyforge.local\n', stderr: '' };
  });
  await p.ensureAdmin(version);
  const state = `${home}/.local/state/polyforge/station/aihub`;
  assert.deepEqual(calls, [['aihub', 'init', '--data-dir', `${state}/data`, '--role', 'admin']]);
});

test('the default hub signs in to the built-in AIHub on the port the host configuration names', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hostop-identity-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const key = 'ab'.repeat(24);
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_identity', kind: 'install', aihubPort: 8455, address: '192.0.2.10:8443' },
    async (_file, args) => {
      writeFileSync(args[args.indexOf('--key-out') + 1], `${key}\n`, { mode: 0o600 });
      return { code: 0, stdout: 'aihub init: created the user usr_Fixture1 (writer) and the project workstation; the key is in … (0600)\n', stderr: '' };
    });
  await p.init(version);
  const path = join(home, '.local/state/polyforge/station/config/config.toml');
  assert.deepEqual(configFile(path).read().hub.default, { server: 'http://127.0.0.1:8455', user_id: 'usr_Fixture1' });
});

test('installed host files record the AIHub port and refuse one that meets the page or preview port', async t => {
  const mk = () => {
    const home = mkdtempSync(join(tmpdir(), 'hostop-ports-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const app = { lang: 'C.UTF-8', start: async () => {}, stop: async () => {}, isActive: async () => false, restartIdentity: async () => null };
    const platform = options => linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_ports', kind: 'install', ...options },
      async () => { throw new Error('no command expected'); }, app);
    const host = join(home, '.local/state/polyforge/station/host');
    mkdirSync(host, { recursive: true, mode: 0o700 });
    return { platform, host, home };
  };
  // An install that names no AIHub port keeps the default one, and a replay names the same port again.
  const plain = mk();
  await plain.platform({ port: 30141 }).installFiles();
  assert.deepEqual(JSON.parse(readFileSync(join(plain.host, 'host.json'), 'utf8')),
    { port: 30141, aihubPort: 8420, origin: 'http://127.0.0.1:30141', preview: 'http://127.0.0.1:30142' });
  assert.equal(readFileSync(join(plain.host, 'aihub.env'), 'utf8'), 'PF_AIHUB_LISTEN=127.0.0.1:8420\n');
  // The station and the pf wrapper reach the host's own engine data and config under the state directory.
  const env = readFileSync(join(plain.host, 'station.env'), 'utf8');
  assert.match(env, /^PF_STATION_AIHUB_PORT=8420$/m);
  assert.match(env, /^POLYFORGE_DATA_DIR=.*\.local\/state\/polyforge\/station\/engine$/m);
  assert.match(env, /^POLYFORGE_CONFIG_DIR=.*\.local\/state\/polyforge\/station\/config$/m);
  assert.equal(readFileSync(join(plain.home, '.local/bin/pf'), 'utf8'),
    pfWrapper(`${plain.home}/.local/lib/polyforge`, `${plain.home}/.local/state/polyforge/station`));
  assert.match(readFileSync(join(plain.home, '.local/bin/pf'), 'utf8'), /^export POLYFORGE_DATA_DIR POLYFORGE_CONFIG_DIR$/m);
  // A configured AIHub port may not change under the operation that named it.
  await assert.rejects(plain.platform({ port: 30141, aihubPort: 8455 }).installFiles(), /hostop-aihub-port-invalid/);
  const chosen = mk();
  await chosen.platform({ port: 30141, aihubPort: 8455 }).installFiles();
  assert.equal(readFileSync(join(chosen.host, 'aihub.env'), 'utf8'), 'PF_AIHUB_LISTEN=127.0.0.1:8455\n');
  // The page and preview listeners are port and port + 1; the AIHub port must stay off both.
  for (const aihubPort of [30141, 30142]) {
    await assert.rejects(mk().platform({ port: 30141, aihubPort }).installFiles(), /hostop-aihub-port-invalid/);
  }
});

test('a failed config write fails the step so a replay runs init and the writes again', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hostop-identity-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, '.local/state/polyforge/station/config/config.toml');
  const file = configFile(path), section = { hub: 'default' };
  let attempts = 0;
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_identity', kind: 'install', address: '192.0.2.10:8443' }, async (_file, args) => {
    assert.equal(args[1], 'init');
    if (++attempts === 1) await file.update(section, { server: 'http://example.invalid', max_jobs: 7 }, file.read(section));
    writeFileSync(args[args.indexOf('--key-out') + 1], 'cd'.repeat(24));
    return { code: 0, stdout: 'aihub init: the user usr_x was already there\n', stderr: '' };
  });
  await assert.rejects(p.init(version), /hostop-identity-failed/);
  assert.deepEqual(file.read(section).value, { server: 'http://example.invalid', max_jobs: 7 });
  assert.ok(!readFileSync(path, 'utf8').includes('cd'.repeat(24)));
  await p.init(version);
  assert.equal(attempts, 2);
  assert.deepEqual(file.read(section).value, { server: 'http://127.0.0.1:8420', max_jobs: 7, user_id: 'usr_x' });
});

test('socket readiness requires a matching live host watch with jobs and cells', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hostop-ready-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const good = { version, shutting_down: false, jobs: [], cells: [] };
  let status, code = 0;
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_ready', kind: 'install' }, async (_, args, cwd, timeout) => {
    assert.equal(cwd, home);
    assert.equal(timeout, 2000);
    if (args.at(-2) === '--json' && args.at(-1) === 'version') return { code: 0, stdout: JSON.stringify({ version }) };
    assert.deepEqual(args.slice(-3), ['--json', 'watch', '--host']);
    assert.deepEqual(args.slice(0, 4), ['--config', `${home}/.local/state/polyforge/station/config/config.toml`, '--socket', `${home}/.local/state/polyforge/station/engine/daemon.sock`]);
    return { code, stdout: JSON.stringify(status) };
  });
  for (status of [null, { ...good, version: 'other' }, { ...good, shutting_down: true }, { ...good, jobs: {} }, { ...good, cells: null }]) {
    assert.equal(await p.socketReady(version), false);
  }
  status = good;
  assert.equal(await p.socketReady(version), true);
  code = 1;
  assert.equal(await p.socketReady(version), false);
});

test('stationIssue reads the refusal after the last start marker in the station log', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hostop-station-log-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const host = join(home, '.local/state/polyforge/station/host');
  mkdirSync(join(host, 'logs'), { recursive: true, mode: 0o700 });
  const refusal = 'pf daemon: refusing to start: another station is listening on /root/.local/share/polyforge/daemon.sock';
  const log = join(host, 'logs/station.log');
  writeFileSync(log, '--- polyforge start 2026-01-02T03:04:05.000Z ---\npf daemon: old refusal\n' +
    `--- polyforge start 2026-01-02T03:05:05.000Z ---\npf daemon: boot ok\n${refusal}\n`);
  const p = linuxPlatform({ name: 'fixture', home, uid: 1000 }, { id: 'op_log', kind: 'install' },
    async () => { throw new Error('no command expected'); });
  assert.equal(await p.stationIssue(), refusal);
  writeFileSync(log, '--- polyforge start 2026-01-02T03:04:05.000Z ---\npf daemon: old refusal\n--- polyforge start 2026-01-02T03:05:05.000Z ---\n');
  assert.equal(await p.stationIssue(), undefined);
  rmSync(log);
  assert.equal(await p.stationIssue(), undefined);
});

test('an install refuses a pf entry whose wrapper is not this host\'s own, without touching it', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hostop-entry-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, '.local/state/polyforge/station');
  mkdirSync(join(state, 'host'), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  // A wrapper an earlier install (or the account's own pf) left behind differs from the host's own wrapper.
  const foreign = '#!/bin/sh\nexec /somewhere/else/bin/pf "$@"\n';
  writeFileSync(join(home, '.local/bin/pf'), foreign);
  const app = { lang: 'C.UTF-8', start: async () => {}, stop: async () => {}, isActive: async () => false, restartIdentity: async () => null };
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_entry', kind: 'install', port: 30141 },
    async () => { throw new Error('no command expected'); }, app);
  await assert.rejects(p.installFiles(), /hostop-pf-entry-conflict/);
  assert.equal(readFileSync(join(home, '.local/bin/pf'), 'utf8'), foreign);
});
