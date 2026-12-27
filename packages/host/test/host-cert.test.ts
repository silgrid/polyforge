// carries: packages/host/src/host-cert.ts
// The station's own certificate is a single self-signed pair under <state>/host/tls: ensureHostCert signs it with
// the system's openssl the first time and leaves it alone afterwards; parseHostCert is the one reader every
// consumer's pin and fingerprint come from.
import assert from 'node:assert/strict';
import { X509Certificate, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ensureHostCert, hostTlsPaths, parseHostCert } from '../src/host-cert.ts';

const unix = { skip: process.platform === 'win32' && 'needs the system openssl' };
const pinRe = /^[A-Za-z0-9_-]{43}$/;
const fingerprintRe = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;

async function state(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-cert-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const mode = (path: string) => statSync(path).mode & 0o777;

test('hostTlsPaths names the pair under <state>/host/tls', () => {
  const { dir, cert, key } = hostTlsPaths('/state');
  assert.equal(dir, join('/state', 'host', 'tls'));
  assert.equal(cert, join(dir, 'server.crt'));
  assert.equal(key, join(dir, 'server.key'));
});

test('parseHostCert accepts one certificate and normalizes its PEM', async t => {
  const root = await state(t);
  const first = await ensureHostCert(root, { address: '192.0.2.10:8443' });
  const crlf = first.pem.replace(/\n/g, '\r\n').replace(/$/, '\n\n\n');
  const parsed = parseHostCert(crlf);
  assert.ok(parsed);
  assert.equal(parsed.pem, first.pem);
  assert.equal(parsed.pin, first.pin);
  assert.match(parsed.pin, pinRe);
  assert.match(parsed.fingerprint256, fingerprintRe);
  const der = new X509Certificate(parsed.pem).raw;
  const digest = createHash('sha256').update(der).digest('hex');
  assert.equal(parsed.fingerprint256, digest.toUpperCase().match(/../g)!.join(':'));
  assert.equal(parsed.pin, Buffer.from(digest, 'hex').toString('base64url'));
});

test('parseHostCert refuses empty text, garbage and a chain', async t => {
  const root = await state(t);
  const one = await ensureHostCert(root, { address: '192.0.2.10' });
  assert.equal(parseHostCert(''), undefined);
  assert.equal(parseHostCert('not a certificate'), undefined);
  assert.equal(parseHostCert(`${one.pem}${one.pem}`), undefined);
});

test('ensureHostCert signs the pair the first time: both files 0600, SAN by IP address', unix, async t => {
  const root = await state(t);
  const first = await ensureHostCert(root, { address: '192.0.2.10:8443' });
  const { cert, key } = hostTlsPaths(root);
  assert.equal(first.certPath, cert);
  assert.equal(first.keyPath, key);
  assert.equal(mode(cert), 0o600);
  assert.equal(mode(key), 0o600);
  const view = new X509Certificate(first.pem);
  assert.equal(view.subjectAltName, 'IP Address:192.0.2.10, DNS:localhost, IP Address:127.0.0.1');
  assert.equal(view.subject, 'CN=192.0.2.10');
  // Safari only trusts the profile Apple allows: ≤825-day validity plus serverAuth, CA and key usages.
  assert.equal((Date.parse(view.validTo) - Date.parse(view.validFrom)) / 86_400_000, 800);
  // Node 24 has no x509.extensions accessor: its keyUsage getter names the EKU OIDs, and the signer's own
  // tool reads the two bit-level extensions back.
  assert.ok(view.ca);
  assert.deepEqual(view.keyUsage, ['1.3.6.1.5.5.7.3.1']); // id-kp-serverAuth
  const ext = (name: string) => execFileSync('openssl', ['x509', '-in', cert, '-noout', '-ext', name], { encoding: 'utf8' });
  assert.match(ext('keyUsage'), /X509v3 Key Usage: critical\s+Digital Signature, Key Encipherment, Certificate Sign/);
  assert.match(ext('basicConstraints'), /X509v3 Basic Constraints: critical\s+CA:TRUE/);
  assert.equal(parseHostCert(readFileSync(cert, 'utf8'))!.pin, first.pin);
});

test('ensureHostCert signs a DNS-named address with a DNS SAN entry', unix, async t => {
  const root = await state(t);
  const first = await ensureHostCert(root, { address: 'host.example.com:8443' });
  const view = new X509Certificate(first.pem);
  assert.equal(view.subjectAltName, 'DNS:host.example.com, DNS:localhost, IP Address:127.0.0.1');
  assert.equal(view.subject, 'CN=host.example.com');
});

test('ensureHostCert keeps a pair that parses and does not sign again', unix, async t => {
  const root = await state(t);
  const first = await ensureHostCert(root, { address: '192.0.2.10' });
  const again = await ensureHostCert(root, { address: 'another.example.com' });
  assert.equal(again.pem, first.pem);
  assert.equal(again.pin, first.pin);
  assert.equal(again.fingerprint256, first.fingerprint256);
});

test('a renewed pair replaces the old one only once signed', unix, async t => {
  const root = await state(t);
  const first = await ensureHostCert(root, { address: '192.0.2.10' });
  const { dir, cert, key } = hostTlsPaths(root);
  const pair = () => [cert, key].map(path => readFileSync(path, 'utf8'));
  const before = pair();
  const failing = async () => ({ code: 1, stdout: '', stderr: 'req: cannot write' });
  await assert.rejects(ensureHostCert(root, { address: 'box.example.com', renew: true, run: failing }), /exited 1/);
  assert.deepEqual(pair(), before);
  assert.deepEqual(readdirSync(dir).sort(), ['server.crt', 'server.key']);
  const renewed = await ensureHostCert(root, { address: 'box.example.com', renew: true });
  assert.notEqual(renewed.pin, first.pin);
  assert.equal(new X509Certificate(readFileSync(cert, 'utf8')).subject, 'CN=box.example.com');
  assert.notEqual(pair()[1], before[1]);
});

test('ensureHostCert replaces a broken pair whole', unix, async t => {
  const root = await state(t);
  const first = await ensureHostCert(root, { address: '192.0.2.10' });
  const { cert, key } = hostTlsPaths(root);
  writeFileSync(cert, 'mangled');
  const second = await ensureHostCert(root, { address: '192.0.2.10' });
  assert.notEqual(second.pin, first.pin);
  assert.equal(mode(cert), 0o600);
  assert.equal(mode(key), 0o600);
  // The other half-missing shape: only the key survives, the pair is signed anew.
  await rm(cert, { force: true });
  const third = await ensureHostCert(root, { address: '192.0.2.10' });
  assert.notEqual(third.pin, second.pin);
});

test('ensureHostCert leaves no pair and no scratch behind when openssl fails', async t => {
  const root = await state(t);
  const { dir } = hostTlsPaths(root);
  const asked: (readonly string[])[] = [];
  const failing = async (file: string, args: readonly string[]) => {
    asked.push([file, ...args]);
    return { code: 1, stdout: '', stderr: 'req: cannot write' };
  };
  await assert.rejects(ensureHostCert(root, { address: '192.0.2.10', run: failing }), /exited 1/);
  assert.equal(asked.length, 1);
  const [file, ...argv] = asked[0];
  assert.equal(file, 'openssl');
  assert.deepEqual(argv.slice(0, 8), ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '800', '-nodes']);
  assert.equal(argv[8], '-keyout');
  assert.match(argv[9]!, /\.gen-[^/]*\/server\.key$/); // a scratch name beside the pair, never the pair itself
  assert.equal(argv[10], '-out');
  assert.match(argv[11]!, /\.gen-[^/]*\/server\.crt$/);
  assert.deepEqual(argv.slice(12), [
    '-subj', '/CN=192.0.2.10',
    '-addext', 'subjectAltName=IP:192.0.2.10,DNS:localhost,IP:127.0.0.1',
    '-addext', 'extendedKeyUsage=serverAuth',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign',
  ]);
  assert.deepEqual(readdirSync(dir), []);
});

test('ensureHostCert rejects when openssl is missing or writes an unreadable certificate', async t => {
  const root = await state(t);
  const missing = async () => { throw new Error('openssl is not installed'); };
  await assert.rejects(ensureHostCert(root, { address: '192.0.2.10', run: missing }), /not installed/);
  const { dir } = hostTlsPaths(root);
  const garbage = async (_file: string, args: readonly string[]) => {
    writeFileSync(args[args.indexOf('-out') + 1]!, 'not a certificate');
    return { code: 0, stdout: '', stderr: '' };
  };
  await assert.rejects(ensureHostCert(root, { address: '192.0.2.10', run: garbage }), /does not parse/);
  assert.deepEqual(readdirSync(dir), []);
});
