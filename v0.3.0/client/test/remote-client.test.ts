// carries: v0.3.0/client/src/renderer/settings/remote-client.ts, v0.3.0/client/src/renderer/settings/qr.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encode } from 'uqr';
import { qrPath } from '../src/renderer/settings/qr.ts';
import { compareVersions, hostnamePattern, hostRemoteOf, remoteMoving, remoteReason } from '../src/renderer/settings/remote-client.ts';

test('the route\'s status is read field by field; links must be https (the address may be http), unknown fields drop', () => {
  const view = {
    state: 'connected', enabled: true, hostname: 'polyforge', allowTailnet: true, address: 'https://polyforge.tail1234.ts.net',
    login: 'owner@example.com', keyExpiry: '2027-05-30T00:00:00Z', authUrl: 'javascript:alert(1)', adminUrl: 'https://user@login.tailscale.com/admin',
    installed: '1.104.7', latest: '1.106.2', minimum: 'v1', reason: 'update-failed', detail: 'tail', qr: 'data:image/png;base64,xx',
    job: { kind: 'update', step: 'download', download: { received: 10, total: -1 }, version: '1.106.2', elapsedMs: 900 },
  };
  assert.deepEqual(hostRemoteOf(view), {
    state: 'connected', enabled: true, hostname: 'polyforge', allowTailnet: true, address: 'https://polyforge.tail1234.ts.net',
    login: 'owner@example.com', keyExpiry: '2027-05-30T00:00:00Z', installed: '1.104.7', latest: '1.106.2', reason: 'update-failed', detail: 'tail',
    job: { kind: 'update', step: 'download', download: { received: 10 }, version: '1.106.2', elapsedMs: 900 },
  });
  assert.deepEqual(hostRemoteOf({ state: 'off' }), { state: 'off', enabled: false, hostname: '', allowTailnet: false });
  assert.equal(hostRemoteOf({ state: 'waiting-login', authUrl: 'https://login.tailscale.com/a/1' }).authUrl, 'https://login.tailscale.com/a/1');
  assert.equal(hostRemoteOf({ state: 'connected', address: 'http://polyforge' }).address, 'http://polyforge');
  assert.equal(hostRemoteOf({ state: 'connected', address: 'ftp://polyforge' }).address, undefined);
  assert.equal(hostRemoteOf({ state: 'installing', job: { kind: 'sleep' } }).job, undefined);
  for (const broken of [null, [], {}, { state: 'asleep' }, { state: 3 }]) assert.throws(() => hostRemoteOf(broken), /无法识别/);
});

test('a state on its way to another, or a job, keeps the page polling; a settled one stops it', () => {
  for (const state of ['installing', 'starting', 'waiting-login', 'waiting-approval', 'waiting-https']) {
    assert.equal(remoteMoving(hostRemoteOf({ state })), true, state);
  }
  for (const state of ['unsupported', 'off', 'connected', 'needs-reauth', 'error']) assert.equal(remoteMoving(hostRemoteOf({ state })), false, state);
  assert.equal(remoteMoving(hostRemoteOf({ state: 'connected', job: { kind: 'update' } })), true);
});

test('each reason code reads as a sentence; an unknown one is named', () => {
  for (const code of ['not-supervised', 'launcher-outdated', 'invalid-command', 'key-expired', 'logged-out', 'download-failed', 'verify-failed',
    'install-failed', 'daemon-failed', 'login-timeout', 'serve-failed', 'update-failed', 'tailscale-not-installed', 'tailscale-hostname-invalid',
    'tailscale-start-failed', 'tailscale-not-ready', 'tailscale-update-failed', 'operation-in-progress', 'supervisor-stopping',
    'supervisor-unavailable', 'supervisor-timeout', 'supervisor-response-invalid']) {
    assert.doesNotMatch(remoteReason(code), /操作未完成/, code);
  }
  assert.match(remoteReason('update-failed'), /已退回之前的版本，仍在运行/);
  assert.equal(remoteReason('launcher-outdated'), remoteReason('invalid-command'));
  assert.equal(remoteReason('tailnet-on-fire'), '对外访问操作未完成（tailnet-on-fire）。');
});

test('hostnames are DNS labels; versions compare numerically', () => {
  for (const name of ['polyforge', 'polyforge-gcp-dev', 'a', '0', 'a'.repeat(63)]) assert.match(name, hostnamePattern);
  for (const name of ['', '-polyforge', 'polyforge-', 'Polyforge', 'poly_forge', 'poly.forge', 'a'.repeat(64), 'polyforge '])
    assert.doesNotMatch(name, hostnamePattern, name);
  assert.ok(compareVersions('1.104.7', '1.106.2') < 0);
  assert.ok(compareVersions('1.110.0', '1.99.9') > 0);
  assert.equal(compareVersions('1.104', '1.104.0'), 0);
});

test('the QR code\'s path draws exactly the encoded dark modules, quiet zone included', () => {
  const value = 'https://login.tailscale.com/a/1f2e3d4c5b6a';
  const { size, data } = encode(value, { ecc: 'M', border: 2 });
  const drawn = qrPath(value);
  assert.equal(drawn.size, size);
  const grid = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  for (const [, x, y, width] of drawn.path.matchAll(/M(\d+) (\d+)h(\d+)v1H\d+z/g)) {
    for (let column = Number(x); column < Number(x) + Number(width); column++) grid[Number(y)][column] = true;
  }
  assert.deepEqual(grid, data);
  assert.ok(data[0].every(dark => !dark) && data[1].every(dark => !dark), 'two light rows of quiet zone');
});
