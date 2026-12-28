import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPS } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import { authorize } from '../src/authorize.ts';
import { Auth } from '../src/auth.ts';
import { createDevices } from '../src/devices.ts';

const host = { kind: 'user' } as const;
const open = { kind: 'none' } as const;
const origin = new URL('https://device.invalid');
const signal = new AbortController().signal;

function hostCert(t: { after(run: () => void): void }, address: string) {
  const state = mkdtempSync(join(tmpdir(), 'own-cert-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const dir = join(state, 'host', 'tls');
  mkdirSync(dir, { recursive: true });
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '3650', '-nodes',
    '-keyout', join(dir, 'server.key'), '-out', join(dir, 'server.crt'), '-subj', `/CN=${address}`,
    '-addext', `subjectAltName=IP:${address},DNS:localhost,IP:127.0.0.1`]);
  const cert = new X509Certificate(readFileSync(join(dir, 'server.crt')));
  return { certPath: join(dir, 'server.crt'), pem: readFileSync(join(dir, 'server.crt'), 'utf8'),
    fingerprint256: cert.fingerprint256, pin: createHash('sha256').update(cert.raw).digest('base64url') };
}

function service(t: { after(run: () => void): void }, primary: URL, ownCertPem?: () => string | undefined) {
  const state = mkdtempSync(join(tmpdir(), 'paired-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const auth = new Auth('fixture');
  let revoked = 0;
  const devices = createDevices({ auth, state, password: 'fixture', primary, revoked: () => revoked++,
    ...(ownCertPem && { ownCertPem }) });
  return { devices, auth, revoked: () => revoked };
}

const refusal = (status: number, code: string) => (error: unknown) =>
  error instanceof PfError && error.code === `HTTP-${status}` && JSON.parse(error.extra!.text).code === code;

test('a device refusal keeps its response envelope key order', t => {
  const { devices } = service(t, origin);
  assert.throws(() => devices.claim(open, { body: { ticket: 'x' }, origin, previous: [] }, signal), (error: unknown) => {
    assert.ok(error instanceof PfError);
    assert.equal(error.extra?.text, '{"code":"invalid-request","ok":false,"outcome":"refused"}');
    return true;
  });
});

test('a web claim consumes one ticket and removing the device ends its login', t => {
  const { devices, auth, revoked } = service(t, origin);
  const { token } = auth.issue([]);
  const { url } = devices.pair(host, { token, body: {} }, signal);
  const body = { ticket: url.split('#v1.')[1], platform: 'web', name: 'phone' };
  const claim = () => devices.claim(open, { body, origin, previous: [] }, signal);
  const { session, answer } = claim();
  assert.equal('credential' in answer, false);
  assert.equal(auth.device(session.token), answer.deviceId);
  assert.throws(claim, { code: 'HTTP-401' });
  const device = { kind: 'device' } as const;
  const pair = OPS.find(op => op.path === '/api/devices/pairing' && op.method === 'POST')!;
  assert.equal(authorize(device, pair), false);
  assert.equal(authorize(host, pair), true);
  assert.equal(devices.list(device, { token: session.token }, signal).devices[0].current, true);
  devices.remove(device, { id: answer.deviceId }, signal);
  assert.equal(revoked(), 1);
  assert.equal(auth.active(session.token), false);
  assert.equal(auth.active(token), true);
});

test('a ticket names the primary origin: a claim on another address is refused and keeps the ticket', t => {
  const primary = new URL('https://203.0.113.7');
  const { devices, auth } = service(t, primary);
  const { token } = auth.issue([]);
  const paired = devices.pair(host, { token, body: {} }, signal);
  assert.equal(paired.origin, primary.origin);
  assert.equal(paired.cleartext, false);
  // An https primary outside the tailnet without its own certificate says the code carries no pin.
  assert.equal(paired.caMissing, true);
  const body = { ticket: paired.url.split('#v1.')[1], platform: 'android', name: 'Pixel 7' };
  const elsewhere = new URL('http://127.0.0.1:30180');
  assert.throws(() => devices.claim(open, { body, origin: elsewhere, previous: [] }, signal),
    refusal(403, 'pairing-origin-mismatch'));
  const { answer } = devices.claim(open, { body, origin: primary, previous: [] }, signal);
  assert.equal(answer.name, 'Pixel 7');
});

test('a self-signed https host outside the tailnet pins its certificate in the code and serves it over the ca route', t => {
  const cert = hostCert(t, '203.0.113.7');
  const primary = new URL('https://203.0.113.7:8443');
  const { devices, auth } = service(t, primary, () => readFileSync(cert.certPath, 'utf8'));
  const { token } = auth.issue([]);
  const paired = devices.pair(host, { token, body: {} }, signal);
  const match = /#v1\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(paired.url)!;
  assert.equal(match[2], cert.pin);
  assert.equal(paired.caFingerprint, cert.fingerprint256);
  assert.match(cert.fingerprint256, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.equal(paired.caMissing, undefined);
  assert.equal(paired.cleartext, false);
  assert.deepEqual(devices.ca(), { ca: cert.pem, fingerprint: cert.fingerprint256 });
  assert.equal(devices.caPem(), cert.pem);
  const body = { ticket: match[1], platform: 'android', name: 'Pixel 7' };
  assert.equal(devices.claim(open, { body, origin: primary, previous: [] }, signal).answer.name, 'Pixel 7');
});

test('an https host whose certificate cannot be read says the code carries no pin; the ca route is unavailable', t => {
  const primary = new URL('https://203.0.113.7:8443');
  const unreadable = service(t, primary, () => 'not a certificate');
  const paired = unreadable.devices.pair(host, { token: unreadable.auth.issue([]).token, body: {} }, signal);
  assert.match(paired.url, /^https:\/\/203\.0\.113\.7:8443\/app\/pair#v1\.[A-Za-z0-9_-]{43}$/);
  assert.equal(paired.caMissing, true);
  assert.equal(paired.caFingerprint, undefined);
  assert.throws(() => unreadable.devices.ca(), refusal(502, 'host-ca-unavailable'));
  assert.throws(() => unreadable.devices.caPem(), refusal(502, 'host-ca-unavailable'));
  const throwing = service(t, primary, () => { throw new Error('the certificate file is gone'); });
  assert.equal(throwing.devices.pair(host, { token: throwing.auth.issue([]).token, body: {} }, signal).caMissing, true);
  assert.throws(() => throwing.devices.ca(), refusal(502, 'host-ca-unavailable'));
});

test('a host without its own certificate answers no-host-ca; a tailnet or plain http address never carries a pin', t => {
  const none = service(t, origin);
  assert.throws(() => none.devices.ca(), refusal(404, 'no-host-ca'));
  assert.throws(() => none.devices.caPem(), refusal(404, 'no-host-ca'));
  const cert = hostCert(t, '203.0.113.7');
  const tailnet = service(t, new URL('https://polyforge.tail1234.ts.net'), () => readFileSync(cert.certPath, 'utf8'));
  const ts = tailnet.devices.pair(host, { token: tailnet.auth.issue([]).token, body: {} }, signal);
  assert.match(ts.url, /#v1\.[A-Za-z0-9_-]{43}$/);
  assert.equal('caFingerprint' in ts, false);
  assert.equal('caMissing' in ts, false);
  assert.equal(ts.cleartext, false);
  const loopback = service(t, new URL('http://127.0.0.1:30180'));
  const local = loopback.devices.pair(host, { token: loopback.auth.issue([]).token, body: {} }, signal);
  assert.match(local.url, /#v1\.[A-Za-z0-9_-]{43}$/);
  assert.equal('caMissing' in local, false);
  assert.equal(local.cleartext, true);
});
