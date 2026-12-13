import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { configFile } from '@polyforge/settings';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { linuxPlatform } from '../linux.ts';

const version = '0.3.0-rc.5';

test('a first install signs the default hub in to the new built-in AIHub in a private configuration', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hostop-identity-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const pf = `${home}/.local/lib/polyforge/releases/${version}/bin/pf`;
  const calls = [];
  const key = 'ab'.repeat(24);
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_identity', kind: 'install', remote: false }, async (file, args, cwd, _timeout, input) => {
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
  assert.deepEqual(calls, [
    ['aihub', 'init', '--data-dir', `${state}/data`, '--key-out', `${state}/hostop-init.key`],
  ]);
  const path = join(home, '.config/polyforge/config.toml');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(readFileSync(path, 'utf8').includes(key));
  assert.deepEqual(configFile(path).read().hub.default, { server: 'http://127.0.0.1:8420', user_id: 'usr_Fixture1' });
  assert.equal(calls.flat().includes(key), false);
  assert.equal(existsSync(`${state}/hostop-init.key`), false);
});

test('a failed config write fails the step so a replay runs init and the writes again', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hostop-identity-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, '.config/polyforge/config.toml');
  const file = configFile(path), section = { hub: 'default' };
  let attempts = 0;
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_identity', kind: 'install', remote: false }, async (_file, args) => {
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
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_ready', kind: 'install', remote: false }, async (_, args, cwd, timeout) => {
    assert.equal(cwd, home);
    assert.equal(timeout, 2000);
    if (args.join(' ') === '--json version') return { code: 0, stdout: JSON.stringify({ version }) };
    assert.deepEqual(args, ['--json', 'watch', '--host']);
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
