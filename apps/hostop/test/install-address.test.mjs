import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addressShape, installAddressIssue, linuxPlatform, originOf } from '../linux.ts';

const A = '0.3.0-rc.5', B = '0.3.0-rc.6';

test('an address names both origins: a port carries them, a bare name keeps the tailnet Serve convention', () => {
  assert.deepEqual(originOf('192.0.2.10:8443'), { origin: 'https://192.0.2.10:8443', preview: 'https://192.0.2.10:8444' });
  assert.deepEqual(originOf('box.example.com'), { origin: 'https://box.example.com', preview: 'https://box.example.com:8443' });
  assert.equal(addressShape.test('192.0.2.10:8443'), true);
  assert.equal(addressShape.test('box.example.com'), true);
  assert.equal(addressShape.test('[2001:db8::1]:8443'), false);
});

test('a remote install names the origin when the host has none, and never a different one; the Mac host is exempt', () => {
  assert.equal(installAddressIssue('install', false, {}, undefined), 'hostop-address-required');
  assert.equal(installAddressIssue('install', false, { origin: 'https://box.example.com' }, undefined), undefined);
  assert.equal(installAddressIssue('install', false, {}, '192.0.2.10:8443'), undefined);
  assert.equal(installAddressIssue('install', false, {}, 'bad host'), 'hostop-address-invalid');
  assert.equal(installAddressIssue('install', false, { origin: 'https://box.example.com' }, 'other.example.com'), 'hostop-address-invalid');
  assert.equal(installAddressIssue('install', false, { origin: 'https://box.example.com' }, 'box.example.com'), undefined);
  assert.equal(installAddressIssue('install', true, {}, undefined), undefined);
  assert.equal(installAddressIssue('upgrade', false, {}, undefined), undefined);
});

test('the preflight of an install that will sign refuses a host without openssl', async () => {
  const calls = [];
  const p = linuxPlatform({ name: 'root', home: '/root', uid: 0 }, { id: 'op_openssl', kind: 'install', address: '192.0.2.10:8443' },
    async (file, args) => { calls.push([file, ...args]); return { code: 1, stdout: '', stderr: 'not installed' }; });
  await assert.rejects(p.preflight('', B), /hostop-openssl-missing/);
  assert.deepEqual(calls, [['openssl', 'version']]);
});

// The Mac host's release check: the tree of the release an upgrade goes to, without the one it comes from.
function macHome(t, from = A) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hostop-address-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const install = join(home, '.local/lib/polyforge');
  mkdirSync(join(install, 'releases', B, 'bin'), { recursive: true });
  mkdirSync(join(install, 'releases', B, 'runtime/bin'), { recursive: true });
  mkdirSync(join(install, 'releases', B, 'station'), { recursive: true });
  for (const file of ['bin/pf', 'runtime/bin/node', 'station/station.mjs']) writeFileSync(join(install, 'releases', B, file), '');
  writeFileSync(join(install, 'releases', B, '.release.json'), JSON.stringify({ version: B }));
  symlinkSync(`releases/${from}`, join(install, 'current'));
  return { home, install };
}

test('a preflight inspects only the release an operation goes to, not the one it leaves', async t => {
  const { home, install } = macHome(t);
  const none = async () => { throw new Error('no command expected'); };
  const app = { lang: 'C.UTF-8', start: async () => {}, stop: async () => {}, isActive: async () => false, restartIdentity: async () => null };
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_to', kind: 'upgrade' }, none, app);
  await p.preflight(A, B);
  // The tree the operation goes to is still inspected in full.
  rmSync(join(install, 'releases', B, 'station/station.mjs'));
  await assert.rejects(p.preflight(A, B), /hostop-release-invalid/);
});

test('a Mac install with an address still writes the loopback origin and signs no certificate', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hostop-address-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, '.local/state/polyforge/station');
  mkdirSync(join(state, 'host'), { recursive: true, mode: 0o700 });
  const none = async () => { throw new Error('no command expected'); };
  const app = { lang: 'en_US.UTF-8', start: async () => {}, stop: async () => {}, isActive: async () => false, restartIdentity: async () => null };
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_mac', kind: 'install', port: 30143, address: '192.0.2.10:8443' }, none, app);
  await p.installFiles();
  const record = JSON.parse(readFileSync(join(state, 'host/host.json'), 'utf8'));
  assert.equal(record.origin, 'http://127.0.0.1:30143');
  assert.equal(record.preview, 'http://127.0.0.1:30144');
  assert.equal(existsSync(join(state, 'host/tls')), false);
});
