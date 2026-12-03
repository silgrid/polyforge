// Verifying side of the channel's signed envelopes, vendored from workstation/channel/envelope.mjs (keyIdFor,
// checkPayload, verifyEnvelope): a Bundle's launcher may import only node: modules and its own files (bundle/README.md
// packaging rules). test/envelope.test.mjs cross-checks this copy against the original on the same inputs; change
// both together.
//   {"key":"<name>-<first 16 hex of sha256(public key SPKI DER)>","payload":"<base64(payload bytes)>","signature":"<base64(64-byte Ed25519)>"}
import { createHash, createPublicKey, verify } from 'node:crypto';

export const MAX_ENVELOPE_BYTES = 64 * 1024;
const namePattern = /^[a-z][a-z0-9]{0,15}$/;
const keyIdPattern = /^([a-z][a-z0-9]{0,15})-([0-9a-f]{16})$/;
const wordPattern = /^[a-z][a-z0-9-]{0,31}$/;
const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
const publishedPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;

export class EnvelopeError extends Error {}
const fail = message => { throw new EnvelopeError(message); };

/** The key id of PUBLIC_KEY (a KeyObject or PEM) under NAME: NAME-<first 16 hex of sha256(SPKI DER)>. */
export function keyIdFor(publicKey, name) {
  if (!namePattern.test(name ?? '')) fail(`Invalid key name: ${JSON.stringify(name)} (want ${namePattern}).`);
  const key = typeof publicKey === 'string' || Buffer.isBuffer(publicKey) ? createPublicKey(publicKey) : publicKey;
  if (key.asymmetricKeyType !== 'ed25519') fail('Expected an Ed25519 public key.');
  return `${name}-${createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16)}`;
}

/** Parses and checks payload bytes: a JSON object with schema, kind, channel, version and published. Returns it. */
export function checkPayload(bytes, expect = {}) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { fail('Payload is not UTF-8.'); }
  let payload;
  try { payload = JSON.parse(text); } catch { fail('Payload is not JSON.'); }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) fail('Payload is not a JSON object.');
  if (!Number.isSafeInteger(payload.schema) || payload.schema < 1) fail('Payload schema must be a positive integer.');
  for (const field of ['kind', 'channel']) {
    if (typeof payload[field] !== 'string' || !wordPattern.test(payload[field])) fail(`Payload ${field} is missing or invalid.`);
  }
  if (typeof payload.version !== 'string' || !versionPattern.test(payload.version)) fail('Payload version is missing or invalid.');
  if (typeof payload.published !== 'string' || !publishedPattern.test(payload.published)
      || Number.isNaN(Date.parse(payload.published)) || new Date(payload.published).toISOString().slice(0, 19) + 'Z' !== payload.published) {
    fail('Payload published must be a UTC time like 2026-12-20T03:00:00Z.');
  }
  for (const field of ['kind', 'channel', 'version']) {
    if (expect[field] !== undefined && payload[field] !== expect[field]) {
      fail(`Payload ${field} is ${JSON.stringify(payload[field])}, expected ${JSON.stringify(expect[field])}.`);
    }
  }
  return payload;
}

function strictBase64(value, what) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) fail(`Envelope ${what} is not base64.`);
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) fail(`Envelope ${what} is not canonical base64.`);
  return bytes;
}

/**
 * Verifies ENVELOPE_BYTES with PUBLIC_KEY (PEM or KeyObject). The envelope's key id must name this public key
 * (and equal EXPECT.keyId when given). Returns {keyId, payloadBytes, payload}; throws EnvelopeError otherwise.
 */
export function verifyEnvelope(envelopeBytes, publicKey, expect = {}) {
  if (envelopeBytes.length > MAX_ENVELOPE_BYTES) fail(`Envelope exceeds ${MAX_ENVELOPE_BYTES} bytes.`);
  let envelope;
  try { envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(envelopeBytes)); } catch { fail('Envelope is not JSON.'); }
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) fail('Envelope is not a JSON object.');
  const keys = Object.keys(envelope).sort().join(',');
  if (keys !== 'key,payload,signature') fail(`Envelope must have exactly key, payload, signature (has ${keys}).`);
  const match = typeof envelope.key === 'string' && keyIdPattern.exec(envelope.key);
  if (!match) fail('Envelope key id is invalid.');
  const key = typeof publicKey === 'string' || Buffer.isBuffer(publicKey) ? createPublicKey(publicKey) : publicKey;
  if (envelope.key !== keyIdFor(key, match[1])) fail(`Envelope key ${envelope.key} is not this public key.`);
  if (expect.keyId !== undefined && envelope.key !== expect.keyId) fail(`Envelope key is ${envelope.key}, expected ${expect.keyId}.`);
  const payloadBytes = strictBase64(envelope.payload, 'payload');
  const signature = strictBase64(envelope.signature, 'signature');
  if (signature.length !== 64) fail('Envelope signature is not 64 bytes.');
  if (!verify(null, payloadBytes, key, signature)) fail('Envelope signature does not verify.');
  return { keyId: envelope.key, payloadBytes, payload: checkPayload(payloadBytes, expect) };
}
