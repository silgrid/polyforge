import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { linuxPlatform } from '../linux.ts';

const version = '0.3.0-rc.5';

test('a first install signs the default Cell in to the new built-in AIHub through pf config', async t => {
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
    ['config', 'set', 'server', 'http://127.0.0.1:8420'],
    ['config', 'set', 'api_key', '<stdin key>'],
    ['config', 'set', 'user_id', 'usr_Fixture1'],
  ]);
  assert.equal(calls.flat().includes(key), false);
  assert.equal(existsSync(`${state}/hostop-init.key`), false);
});

test('a failed config write fails the step so a replay runs init and the writes again', async t => {
  const home = mkdtempSync(join(tmpdir(), 'hostop-identity-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_identity', kind: 'install', remote: false }, async (_file, args) => {
    if (args[1] === 'init') {
      writeFileSync(args[args.indexOf('--key-out') + 1], 'cd'.repeat(24));
      return { code: 0, stdout: 'aihub init: the user usr_x was already there\n', stderr: '' };
    }
    return { code: args[2] === 'api_key' ? 1 : 0, stdout: '', stderr: '' };
  });
  await assert.rejects(p.init(version), /hostop-identity-failed/);
});
