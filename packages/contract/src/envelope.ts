import { releaseVersion } from './versions.ts';

export const maxEnvelopeBytes = 64 * 1024;
export type ChannelPayload = Record<string, unknown> & { schema: number; kind: string; channel: string; version: string; published: string };
export type EnvelopeExpect = { keyId?: string; channel?: string; kind?: string; version?: string };
export type SignatureCheck = (payload: Uint8Array, signature: Uint8Array) => boolean;
export type KeyIdOf = (name: string) => string;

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

function json(bytes: Uint8Array, what: string, notUtf8: string): Record<string, unknown> {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw invalid(notUtf8); }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw invalid(`${what} is not JSON.`); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${what} is not a JSON object.`);
  return value as Record<string, unknown>;
}

function base64(value: unknown, what: string): Uint8Array {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) throw invalid(`Envelope ${what} is not base64.`);
  const binary = atob(value);
  if (btoa(binary) !== value) throw invalid(`Envelope ${what} is not canonical base64.`);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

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
  try { good = verify(payloadBytes, signature); } catch {}
  if (!good) throw unsigned('Envelope signature does not verify.');
  return { keyId, payloadBytes, payload: checkPayload(payloadBytes, expect) };
}

export function openEnvelope(bytes: Uint8Array, expect: EnvelopeExpect, verify: SignatureCheck): ChannelPayload {
  return readEnvelope(bytes, expect, verify).payload;
}
