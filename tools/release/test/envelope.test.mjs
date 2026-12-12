// carries: tools/release/lib/envelope.mjs packages/contract/src/envelope.ts conformance/tables/envelope-vectors.json
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EnvelopeError, maxEnvelopeBytes, checkPayload, createEnvelope, keyIdFor, verifyEnvelope } from '../lib/envelope.mjs';

const script = fileURLToPath(new URL('../lib/envelope.mjs', import.meta.url));
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
const payload = {
  schema: 2, kind: 'mac-app', channel: 'test', version: '0.3.0-dev.27', published: '2026-12-20T03:00:00Z',
  arch: 'arm64', file: 'Polyforge-0.3.0-dev.27-arm64.zip', size: 3, sha256: 'a'.repeat(64),
};
// Deliberately not JSON.stringify's form: the signature covers these exact bytes.
const payloadBytes = Buffer.from(JSON.stringify(payload, null, 1) + '\n');
const fingerprint = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'envelope-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const run = (args, input) => spawnSync(process.execPath, [script, ...args], { input, encoding: 'utf8' });
const rewrap = (bytes, change) => Buffer.from(JSON.stringify(change(JSON.parse(bytes))));
const vectors = JSON.parse(readFileSync(new URL('../../../conformance/tables/envelope-vectors.json', import.meta.url), 'utf8'));

test('verification follows the shared envelope vectors, refusal messages included', () => {
  for (const c of vectors.cases) {
    const bytes = Buffer.from(c.envelope.padEnd(c.padTo ?? 0, ' '));
    if (c.error) {
      assert.throws(() => verifyEnvelope(bytes, vectors.publicKey, c.expect), error => error instanceof EnvelopeError && error.message === c.message, c.name);
    } else {
      const { keyId, payloadBytes, payload } = verifyEnvelope(bytes, vectors.publicKey, c.expect);
      assert.deepEqual(payload, c.payload, c.name);
      assert.equal(keyId, JSON.parse(c.envelope).key, c.name);
      assert.ok(Buffer.isBuffer(payloadBytes) && payloadBytes.equals(Buffer.from(JSON.parse(c.envelope).payload, 'base64')), c.name);
    }
  }
});

test('key id is NAME-<first 16 hex of sha256(SPKI DER)>, the same from the private and the public key', () => {
  assert.equal(keyIdFor(publicKey, 'dev'), `dev-${fingerprint}`);
  assert.equal(keyIdFor(publicPem, 'dev'), `dev-${fingerprint}`);
  assert.throws(() => keyIdFor(publicKey, 'Dev'), EnvelopeError);
  assert.throws(() => keyIdFor(publicKey, ''), EnvelopeError);
  assert.throws(() => keyIdFor(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey, 'dev'), EnvelopeError);
});

test('envelope has exactly key, payload (base64 of the raw bytes) and a 64-byte Ed25519 signature over them', () => {
  const bytes = createEnvelope(payloadBytes, privateKey, 'dev');
  const envelope = JSON.parse(bytes);
  assert.deepEqual(Object.keys(envelope), ['key', 'payload', 'signature']);
  assert.equal(envelope.key, `dev-${fingerprint}`);
  assert.deepEqual(Buffer.from(envelope.payload, 'base64'), payloadBytes);
  const signature = Buffer.from(envelope.signature, 'base64');
  assert.equal(signature.length, 64);
  // Independent check with node:crypto (what the launcher and openssl do).
  assert.ok(verify(null, payloadBytes, publicKey, signature));
  const result = verifyEnvelope(bytes, publicPem, { keyId: `dev-${fingerprint}`, kind: 'mac-app', channel: 'test', version: '0.3.0-dev.27' });
  assert.deepEqual(result.payloadBytes, payloadBytes);
  assert.deepEqual(result.payload, payload);
});

test('verification refuses tampering, another key, a wrong key id and malformed envelopes', () => {
  const bytes = createEnvelope(payloadBytes, privateKey, 'dev');
  const tampered = Buffer.from(payloadBytes.toString().replace('"size": 3', '"size": 4'));
  const cases = {
    'payload changed': rewrap(bytes, e => ({ ...e, payload: tampered.toString('base64') })),
    'signature of other bytes': rewrap(bytes, e => ({ ...e, signature: sign(null, tampered, privateKey).toString('base64') })),
    'signed by another key, same key id': rewrap(bytes, e => ({ ...e, signature: sign(null, payloadBytes, other.privateKey).toString('base64') })),
    'key id of another key': rewrap(bytes, e => ({ ...e, key: keyIdFor(other.publicKey, 'dev') })),
    'short signature': rewrap(bytes, e => ({ ...e, signature: Buffer.alloc(63).toString('base64') })),
    'non-canonical base64': rewrap(bytes, e => ({ ...e, payload: e.payload.replace(/=*$/, '') })),
    'extra field': rewrap(bytes, e => ({ ...e, note: 'x' })),
    'missing field': rewrap(bytes, ({ signature, ...e }) => e),
    'array': Buffer.from('[]'),
    'not JSON': Buffer.from('{'),
    'too large': Buffer.alloc(maxEnvelopeBytes + 1, 0x20),
  };
  for (const [name, candidate] of Object.entries(cases)) {
    assert.throws(() => verifyEnvelope(candidate, publicPem), EnvelopeError, name);
  }
  assert.throws(() => verifyEnvelope(bytes, other.publicKey), EnvelopeError, 'verified with another public key');
  assert.throws(() => verifyEnvelope(bytes, publicPem, { keyId: `rc-${fingerprint}` }), EnvelopeError, 'expected key id');
  assert.throws(() => verifyEnvelope(bytes, publicPem, { channel: 'dev' }), EnvelopeError, 'expected channel');
  assert.throws(() => verifyEnvelope(bytes, publicPem, { kind: 'bundle' }), EnvelopeError, 'expected kind');
  assert.throws(() => verifyEnvelope(bytes, publicPem, { version: '0.3.0-dev.28' }), EnvelopeError, 'expected version');
});

test('payload must carry schema, kind, channel, version and published', () => {
  const good = { schema: 2, kind: 'bundle', channel: 'dev', version: '0.3.0-dev.28', published: '2026-12-20T03:00:00Z' };
  assert.deepEqual(checkPayload(Buffer.from(JSON.stringify(good))), good);
  const bad = {
    'schema 0': { ...good, schema: 0 }, 'schema string': { ...good, schema: '2' }, 'no kind': { ...good, kind: undefined },
    'channel upper case': { ...good, channel: 'Dev' }, 'version with v': { ...good, version: 'v0.3.0' },
    'version leading zero': { ...good, version: '0.03.0' }, 'version build metadata': { ...good, version: '0.3.0+1' },
    'published with offset': { ...good, published: '2026-12-20T03:00:00+08:00' }, 'published impossible': { ...good, published: '2026-02-30T03:00:00Z' },
    'published millis': { ...good, published: '2026-12-20T03:00:00.000Z' },
  };
  for (const [name, value] of Object.entries(bad)) {
    assert.throws(() => checkPayload(Buffer.from(JSON.stringify(value))), EnvelopeError, name);
  }
  for (const raw of ['[]', 'null', '"x"', '{', '\xff']) assert.throws(() => checkPayload(Buffer.from(raw, 'latin1')), EnvelopeError, raw);
  assert.throws(() => createEnvelope(Buffer.from('{}'), privateKey, 'dev'), EnvelopeError, 'refuses to sign an incomplete payload');
  assert.throws(() => createEnvelope(Buffer.from(JSON.stringify({ ...good, pad: 'x'.repeat(maxEnvelopeBytes) })), privateKey, 'dev'), EnvelopeError, 'size limit');
  assert.throws(() => createEnvelope(payloadBytes, publicKey, 'dev'), EnvelopeError, 'public key cannot sign');
});

test('CLI: sign reads the private key from stdin only, signs every pair, never overwrites; verify prints the payload', t => {
  const dir = tmp(t);
  const second = Buffer.from(JSON.stringify({ ...payload, kind: 'channel-index', version: '0.3.0-dev.27' }));
  writeFileSync(join(dir, 'p1.json'), payloadBytes);
  writeFileSync(join(dir, 'p2.json'), second);
  writeFileSync(join(dir, 'pub.pem'), publicPem);
  const signed = run(['sign', '--name', 'test', join(dir, 'p1.json'), join(dir, 'e1.json'), join(dir, 'p2.json'), join(dir, 'e2.json')], privatePem);
  assert.equal(signed.status, 0, signed.stderr);
  assert.match(signed.stdout, new RegExp(`signed 2 envelope\\(s\\) with test-${fingerprint}`));
  assert.ok(!signed.stdout.includes('PRIVATE') && !signed.stderr.includes('PRIVATE'), 'the key is never echoed');
  const verified = run(['verify', '--public-key', join(dir, 'pub.pem'), '--key-id', `test-${fingerprint}`, '--channel', 'test', join(dir, 'e1.json')]);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(verified.stdout, payloadBytes.toString());
  assert.equal(run(['verify', '--public-key', join(dir, 'pub.pem'), '--kind', 'channel-index', join(dir, 'e2.json')]).status, 0);
  const out = join(dir, 'payload-out.json');
  assert.equal(run(['verify', '--public-key', join(dir, 'pub.pem'), join(dir, 'e1.json'), '--payload-out', out]).status, 0);
  assert.deepEqual(readFileSync(out), payloadBytes);

  const before = readFileSync(join(dir, 'e1.json'));
  const again = run(['sign', '--name', 'test', join(dir, 'p1.json'), join(dir, 'e1.json')], privatePem);
  assert.equal(again.status, 1, 'existing envelope: refused');
  assert.deepEqual(readFileSync(join(dir, 'e1.json')), before);

  writeFileSync(join(dir, 'bad.json'), '{"schema":2}');
  const partial = run(['sign', '--name', 'test', join(dir, 'p1.json'), join(dir, 'e3.json'), join(dir, 'bad.json'), join(dir, 'e4.json')], privatePem);
  assert.equal(partial.status, 1);
  assert.ok(!existsSync(join(dir, 'e3.json')) && !existsSync(join(dir, 'e4.json')), 'nothing written unless every payload signs');

  assert.equal(run(['sign', '--name', 'test', join(dir, 'p1.json'), join(dir, 'e5.json')], '').status, 1, 'no key on stdin');
  assert.equal(run(['sign', '--name', 'test', join(dir, 'p1.json'), join(dir, 'e5.json')], publicPem).status, 1, 'public key on stdin');
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.equal(run(['sign', '--name', 'test', join(dir, 'p1.json'), join(dir, 'e5.json')], ec).status, 1, 'non-Ed25519 key');
  assert.equal(run(['sign', '--name', 'test', '--key', 'x', join(dir, 'p1.json'), join(dir, 'e5.json')], privatePem).status, 2, 'no key option');
  assert.equal(run(['sign', '--name', 'test', join(dir, 'p1.json')], privatePem).status, 2, 'odd argument count');

  writeFileSync(join(dir, 'other.pem'), other.publicKey.export({ type: 'spki', format: 'pem' }));
  assert.equal(run(['verify', '--public-key', join(dir, 'other.pem'), join(dir, 'e1.json')]).status, 1, 'wrong public key');
  assert.equal(run(['verify', '--public-key', join(dir, 'pub.pem'), '--channel', 'dev', join(dir, 'e1.json')]).status, 1, 'wrong channel');
  assert.equal(run(['key-id', '--name', 'dev', '--public-key', join(dir, 'pub.pem')]).stdout, `dev-${fingerprint}\n`);
  assert.equal(run(['nope']).status, 2);
});

test('openssl verifies an envelope signature over the decoded payload (manual check on /verify/)', t => {
  const openssl = spawnSync('openssl', ['version'], { encoding: 'utf8' });
  if (openssl.status !== 0) return t.skip('openssl not installed');
  const dir = tmp(t);
  const envelope = JSON.parse(createEnvelope(payloadBytes, privateKey, 'dev'));
  writeFileSync(join(dir, 'payload'), Buffer.from(envelope.payload, 'base64'));
  writeFileSync(join(dir, 'sig'), Buffer.from(envelope.signature, 'base64'));
  writeFileSync(join(dir, 'pub.pem'), publicPem);
  const result = spawnSync('openssl', ['pkeyutl', '-verify', '-pubin', '-inkey', join(dir, 'pub.pem'), '-rawin', '-in', join(dir, 'payload'), '-sigfile', join(dir, 'sig')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
