// A signed envelope of the self-hosted distribution channels:
//   {"key":"<name>-<first 16 hex of sha256(SPKI DER)>","payload":"<base64(payload bytes)>","signature":"<base64(Ed25519)>"}
// The signature covers the payload's raw bytes; the payload is read only after it verifies (no JSON
// canonicalisation), and every payload carries schema, kind, channel, version and published. The one reader of the
// host and the Mac app (packages/host/src/channel.ts) and, through tools/release/lib/envelope.mjs, of the release kit
// and the home page's build; conformance/tables/envelope-vectors.json pins it. Isomorphic: the caller brings the Ed25519 check.
import { releaseVersion } from './versions.ts';

export const maxEnvelopeBytes = 64 * 1024;
/** What every channel payload carries; the rest is its kind's. */
export type ChannelPayload = Record<string, unknown> & { schema: number; kind: string; channel: string; version: string; published: string };
/** The envelope asked for: signed with `keyId`, its payload of `channel`, `kind` and `version`; an absent field is not checked. */
export type EnvelopeExpect = { keyId?: string; channel?: string; kind?: string; version?: string };
/** Whether `signature` is the caller's key's Ed25519 signature of `payload` (the caller's crypto; false on any doubt). */
export type SignatureCheck = (payload: Uint8Array, signature: Uint8Array) => boolean;
/** The id the caller's key has under the key name `name`: `<name>-<first 16 hex of sha256(SPKI DER)>`. */
export type KeyIdOf = (name: string) => string;

/** Why an envelope was refused: `signature-invalid` another key or a bad signature, `manifest-invalid` anything else. */
export class EnvelopeError extends Error {
  readonly code: 'manifest-invalid' | 'signature-invalid';
  constructor(code: EnvelopeError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

const keyIdPattern = /^([a-z][a-z0-9]{0,15})-([0-9a-f]{16})$/;
const word = /^[a-z][a-z0-9-]{0,31}$/;
const published = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const invalid = (message: string) => new EnvelopeError('manifest-invalid', message);
const unsigned = (message: string) => new EnvelopeError('signature-invalid', message);

/** The JSON object in UTF-8 `bytes`; `what` names them in a refusal, `notUtf8` is the refusal of bytes that are not UTF-8. */
function json(bytes: Uint8Array, what: string, notUtf8: string): Record<string, unknown> {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw invalid(notUtf8); }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw invalid(`${what} is not JSON.`); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${what} is not a JSON object.`);
  return value as Record<string, unknown>;
}

/** Canonical base64 only: the one encoding of its bytes, padding included. */
function base64(value: unknown, what: string): Uint8Array {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) throw invalid(`Envelope ${what} is not base64.`);
  const binary = atob(value);
  if (btoa(binary) !== value) throw invalid(`Envelope ${what} is not canonical base64.`);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

/** The channel payload in `bytes`, of the kind, channel and version `expect` names; throws an EnvelopeError otherwise. */
export function checkPayload(bytes: Uint8Array, expect: EnvelopeExpect = {}): ChannelPayload {
  const payload = json(bytes, 'Payload', 'Payload is not UTF-8.');
  if (!Number.isSafeInteger(payload.schema) || (payload.schema as number) < 1) throw invalid('Payload schema must be a positive integer.');
  for (const field of ['kind', 'channel'] as const) {
    if (typeof payload[field] !== 'string' || !word.test(payload[field])) throw invalid(`Payload ${field} is missing or invalid.`);
  }
  if (typeof payload.version !== 'string' || !releaseVersion.test(payload.version)) throw invalid('Payload version is missing or invalid.');
  const at = payload.published;
  if (typeof at !== 'string' || !published.test(at) || Number.isNaN(Date.parse(at)) || `${new Date(at).toISOString().slice(0, 19)}Z` !== at) {
    throw invalid('Payload published must be a UTC time like 2026-12-20T03:00:00Z.');
  }
  for (const field of ['kind', 'channel', 'version'] as const) {
    if (expect[field] !== undefined && payload[field] !== expect[field]) {
      throw invalid(`Payload ${field} is ${JSON.stringify(payload[field])}, expected ${JSON.stringify(expect[field])}.`);
    }
  }
  return payload as ChannelPayload;
}

/**
 * The key id, payload bytes and payload of a signed envelope once its signature verifies (`verify`) and it is the one
 * `expect` names. With `keyIdOf` the envelope's key id must also be the caller's key's under its name.
 */
export function readEnvelope(bytes: Uint8Array, expect: EnvelopeExpect, verify: SignatureCheck, keyIdOf?: KeyIdOf):
  { keyId: string; payloadBytes: Uint8Array; payload: ChannelPayload } {
  if (bytes.length > maxEnvelopeBytes) throw invalid(`Envelope exceeds ${maxEnvelopeBytes} bytes.`);
  const envelope = json(bytes, 'Envelope', 'Envelope is not JSON.');
  const keys = Object.keys(envelope).sort().join(',');
  if (keys !== 'key,payload,signature') throw invalid(`Envelope must have exactly key, payload, signature (has ${keys}).`);
  const keyId = envelope.key;
  const name = typeof keyId === 'string' ? keyIdPattern.exec(keyId)?.[1] : undefined;
  if (typeof keyId !== 'string' || name === undefined) throw unsigned('Envelope key id is invalid.');
  if (keyIdOf && keyId !== keyIdOf(name)) throw unsigned(`Envelope key ${keyId} is not this public key.`);
  if (expect.keyId !== undefined && keyId !== expect.keyId) throw unsigned(`Envelope key is ${keyId}, expected ${expect.keyId}.`);
  const payloadBytes = base64(envelope.payload, 'payload');
  const signature = base64(envelope.signature, 'signature');
  if (signature.length !== 64) throw unsigned('Envelope signature is not 64 bytes.');
  let good = false;
  try { good = verify(payloadBytes, signature); } catch { /* below */ }
  if (!good) throw unsigned('Envelope signature does not verify.');
  return { keyId, payloadBytes, payload: checkPayload(payloadBytes, expect) };
}

/** The payload of a signed envelope (readEnvelope). */
export function openEnvelope(bytes: Uint8Array, expect: EnvelopeExpect, verify: SignatureCheck): ChannelPayload {
  return readEnvelope(bytes, expect, verify).payload;
}
