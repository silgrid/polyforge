import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { X509Certificate } from 'node:crypto';
import { addressShape, command, installAddressIssue, installHostCert, linuxPlatform, originOf } from '../linux.ts';
import { hostTlsPaths, parseHostCert } from '@polyforge/host';

const unix = { skip: process.platform === 'win32' && 'needs the system openssl' };
const A = '0.3.0-rc.5', B = '0.3.0-rc.6';

test('an address names both origins: a port carries them, a bare name keeps the tailnet Serve convention', () => {
  assert.deepEqual(originOf('192.0.2.10:8443'), { origin: 'https://192.0.2.10:8443', preview: 'https://192.0.2.10:8444' });
  assert.deepEqual(originOf('box.example.com'), { origin: 'https://box.example.com', preview: 'https://box.example.com:8443' });
  assert.equal(addressShape.test('192.0.2.10:8443'), true);
  assert.equal(addressShape.test('box.example.com'), true);
  assert.equal(addressShape.test('[2001:db8::1]:8443'), false);
});

test('the address a remote install names is its origin from now on; only a host that has one may omit it', () => {
  assert.equal(installAddressIssue('install', false, {}, undefined), 'hostop-address-required');
  assert.equal(installAddressIssue('install', false, { origin: 'https://box.example.com' }, undefined), undefined);
  assert.equal(installAddressIssue('install', false, {}, '192.0.2.10:8443'), undefined);
  assert.equal(installAddressIssue('install', false, {}, 'bad host'), 'hostop-address-invalid');
  // A changed address rewrites the origin a previous install left, tailnet names included.
  assert.equal(installAddressIssue('install', false, { origin: 'https://box.example.com' }, 'other.example.com'), undefined);
  assert.equal(installAddressIssue('install', false, { origin: 'https://host.tailnet.ts.net' }, '192.0.2.7:8443'), undefined);
  assert.equal(installAddressIssue('install', false, { origin: 'https://box.example.com' }, 'box.example.com'), undefined);
  assert.equal(installAddressIssue('install', true, {}, undefined), undefined);
  assert.equal(installAddressIssue('upgrade', false, {}, undefined), undefined);
});

test('an install keeps a pair that names its host and re-signs one cut for another address', unix, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hostop-address-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, 'state');
  const cert = hostTlsPaths(state).cert;
  const run = (file, args, timeout) => command(file, [...args], '/', timeout);
  const pin = () => parseHostCert(readFileSync(cert, 'utf8')).pin;
  await installHostCert(state, '192.0.2.10:8443', run);
  assert.equal(new X509Certificate(readFileSync(cert, 'utf8')).subjectAltName,
    'IP Address:192.0.2.10, DNS:localhost, IP Address:127.0.0.1');
  const first = pin();
  // A repair that names the same host keeps the pair, with or without the port.
  await installHostCert(state, '192.0.2.10', run);
  assert.equal(pin(), first);
  // An install that changed the address re-signs, so a pair cut for the old host stops answering for the new one.
  await installHostCert(state, 'box.example.com:9443', run);
  assert.notEqual(pin(), first);
  assert.equal(new X509Certificate(readFileSync(cert, 'utf8')).subjectAltName,
    'DNS:box.example.com, DNS:localhost, IP Address:127.0.0.1');
});

test('an install that names no address keeps the origin and the pair the host already has', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hostop-address-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, '.local/state/polyforge/station');
  const host = join(state, 'host');
  mkdirSync(host, { recursive: true, mode: 0o700 });
  writeFileSync(join(host, 'host.json'),
    `${JSON.stringify({ port: 30143, aihubPort: 8420, origin: 'https://host.tailnet.ts.net', preview: 'https://host.tailnet.ts.net:8443' })}\n`);
  const none = async () => { throw new Error('no command expected'); };
  const app = { lang: 'C.UTF-8', start: async () => {}, stop: async () => {}, isActive: async () => false, restartIdentity: async () => null };
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'op_keep', kind: 'install' }, none, app);
  await p.installFiles();
  const record = JSON.parse(readFileSync(join(host, 'host.json'), 'utf8'));
  assert.equal(record.origin, 'https://host.tailnet.ts.net');
  assert.equal(record.preview, 'https://host.tailnet.ts.net:8443');
  assert.equal(existsSync(join(host, 'tls')), false);
});

test('the preflight of an install that will sign refuses a host without openssl', async () => {
  const calls = [];
  const p = linuxPlatform({ name: 'root', home: '/root', uid: 0 }, { id: 'op_openssl', kind: 'install', address: '192.0.2.10:8443' },
    async (file, args) => { calls.push([file, ...args]); return { code: 1, stdout: '', stderr: 'not installed' }; });
  await assert.rejects(p.preflight(p.current(), B), /hostop-openssl-missing/);
  assert.deepEqual(calls.map(([file]) => file), ['/bin/sh', 'openssl']);
  assert.deepEqual(calls[0].slice(-2), ['/etc/systemd/system/polyforge-station.service', '/etc/systemd/system/polyforge-aihub.service']);
  assert.equal(calls[0][1], '-c');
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
