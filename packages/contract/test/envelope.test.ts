// carries: packages/contract/src/envelope.ts conformance/tables/envelope-vectors.json
import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EnvelopeError, maxEnvelopeBytes, openEnvelope, readEnvelope } from '../src/envelope.ts';
import type { EnvelopeExpect } from '../src/envelope.ts';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const keyId = 'test-0123456789abcdef';
const check = (payload: Uint8Array, signature: Uint8Array) => verify(null, payload, publicKey, signature);
const payload = (extra: Record<string, unknown> = {}) =>
  ({ schema: 2, kind: 'installer', channel: 'test', version: '0.3.0-dev.30', published: '2026-12-05T00:00:00Z', ...extra });
function envelope(body: unknown, { key = privateKey, id = keyId } = {}): Buffer {
  const bytes = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return Buffer.from(JSON.stringify({ key: id, payload: bytes.toString('base64'), signature: sign(null, bytes, key).toString('base64') }));
}
const expect: EnvelopeExpect = { keyId, channel: 'test', kind: 'installer' };
const code = (bytes: Uint8Array, want = expect) => {
  try { openEnvelope(bytes, want, check); } catch (error) { return error instanceof EnvelopeError ? error.code : `raw: ${(error as Error).message}`; }
  return 'opened';
};

test('a verified payload of the channel, kind and version asked for opens', { timeout: 10_000 }, () => {
  assert.equal(openEnvelope(envelope(payload({ file: 'x' })), expect, check).file, 'x');
  assert.equal(openEnvelope(envelope(payload()), { ...expect, version: '0.3.0-dev.30' }, check).version, '0.3.0-dev.30');
});

test('another key or a bad signature is signature-invalid, anything else manifest-invalid', { timeout: 10_000 }, () => {
  const good = JSON.parse(envelope(payload()).toString()) as Record<string, string>;
  const bytes = (fields: Record<string, unknown>) => Buffer.from(JSON.stringify({ ...good, ...fields }));
  const cases: [string, Uint8Array, string][] = [
    ['another key id', envelope(payload(), { id: 'other-0123456789abcdef' }), 'signature-invalid'],
    ['signed by another key', envelope(payload(), { key: other.privateKey }), 'signature-invalid'],
    ['a short signature', bytes({ signature: Buffer.alloc(63).toString('base64') }), 'signature-invalid'],
    ['a changed payload', bytes({ payload: Buffer.from(JSON.stringify(payload({ version: '0.3.0-dev.31' }))).toString('base64') }), 'signature-invalid'],
    ['non-canonical base64', bytes({ payload: `${good.payload}\n` }), 'manifest-invalid'],
    ['non-canonical padding bits', bytes({ signature: good.signature.replace(/.(==?)$/, (_, pad: string) => `B${pad}`) }), 'manifest-invalid'],
    ['an extra key', bytes({ note: 'x' }), 'manifest-invalid'],
    ['not JSON', Buffer.from('{'), 'manifest-invalid'],
    ['too large', Buffer.alloc(maxEnvelopeBytes + 1, 32), 'manifest-invalid'],
    ['another kind', envelope(payload({ kind: 'mac-app' })), 'manifest-invalid'],
    ['another channel', envelope(payload({ channel: 'dev' })), 'manifest-invalid'],
    ['no schema', envelope(payload({ schema: undefined })), 'manifest-invalid'],
    ['a bad version', envelope(payload({ version: 'v0.3.0' })), 'manifest-invalid'],
    ['a bad published', envelope(payload({ published: '2026-12-05' })), 'manifest-invalid'],
    ['a payload that is not an object', envelope('[1]'), 'manifest-invalid'],
  ];
  for (const [what, input, want] of cases) assert.equal(code(input), want, what);
  assert.equal(code(envelope(payload()), { ...expect, version: '0.3.0-dev.29' }), 'manifest-invalid');
  assert.equal(code(envelope(payload())), 'opened');
  // A key the caller cannot even read refuses as a bad signature, not a crash.
  assert.equal((() => { try { openEnvelope(envelope(payload()), expect, () => { throw new Error('bad key'); }); } catch (error) { return (error as EnvelopeError).code; } })(),
    'signature-invalid');
});

type Vector = { name: string; envelope: string; padTo?: number; expect: EnvelopeExpect; payload?: unknown; error?: string; message?: string };
const vectors = JSON.parse(readFileSync(new URL('../../../conformance/tables/envelope-vectors.json', import.meta.url), 'utf8')) as
  { publicKey: string; keyId: string; cases: Vector[] };

test('the shared envelope vectors: what opens, and every refusal\'s code and message', { timeout: 10_000 }, () => {
  const key = createPublicKey(vectors.publicKey);
  const fingerprint = createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);
  const ed25519 = (payload: Uint8Array, signature: Uint8Array) => verify(null, payload, key, signature);
  assert.equal(vectors.keyId, `dev-${fingerprint}`);
  for (const c of vectors.cases) {
    const bytes = Buffer.from(c.envelope.padEnd(c.padTo ?? 0, ' '));
    const read = () => readEnvelope(bytes, c.expect, ed25519, name => `${name}-${fingerprint}`);
    if (c.error) {
      assert.throws(read, (error: unknown) => error instanceof EnvelopeError && error.code === c.error && error.message === c.message, c.name);
    } else {
      const { keyId, payloadBytes, payload } = read();
      assert.deepEqual(payload, c.payload, c.name);
      assert.equal(keyId, (JSON.parse(c.envelope) as { key: string }).key, c.name);
      assert.deepEqual(JSON.parse(new TextDecoder().decode(payloadBytes)), c.payload, c.name);
    }
  }
});

test('without the caller\'s key id rule, a pinned key id alone decides the key', { timeout: 10_000 }, () => {
  const pinned = vectors.cases.find(c => c.name === 'the key id of another key')!;
  const key = createPublicKey(vectors.publicKey);
  assert.throws(() => openEnvelope(Buffer.from(pinned.envelope), pinned.expect, (p, s) => verify(null, p, key, s)),
    { code: 'signature-invalid', message: `Envelope key is dev-0000000000000000, expected ${vectors.keyId}.` });
});
