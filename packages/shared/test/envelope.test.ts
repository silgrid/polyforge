// carries: packages/shared/src/envelope.ts
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { test } from 'node:test';
import { EnvelopeError, maxEnvelopeBytes, openEnvelope } from '../src/envelope.ts';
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
