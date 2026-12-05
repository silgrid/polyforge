// A signed envelope of the self-hosted distribution channel (plan-distribution v2 §4.2), as the host service (its
// host-image.ts: the image update check) and the Mac app (its main/channel.ts: the new-version prompt, 「新建 Docker
// 主机」) read one:
//   {"key":"<name>-<first 16 hex of sha256(SPKI DER)>","payload":"<base64(payload bytes)>","signature":"<base64(Ed25519)>"}
// The signature covers the payload's raw bytes; the payload is read only after it verifies. The reference is
// apps/workstation/channel/envelope.mjs (it signs too); it and the launcher's copy stay standalone files, which an older
// release must be able to load on their own.
import { releaseVersion } from './versions.ts';

export const maxEnvelopeBytes = 64 * 1024;
/** What every channel payload carries; the rest is its kind's. */
export type ChannelPayload = Record<string, unknown> & { schema: number; kind: string; channel: string; version: string; published: string };
/** The payload asked for: the envelope must be signed with `keyId`, its payload of `channel` and `kind` (and `version`). */
export type EnvelopeExpect = { keyId: string; channel: string; kind: string; version?: string };
/** Whether `signature` is the channel key's Ed25519 signature of `payload` (the caller's crypto; false on any doubt). */
export type SignatureCheck = (payload: Uint8Array, signature: Uint8Array) => boolean;

/** Why an envelope was refused: `signature-invalid` another key or a bad signature, `manifest-invalid` anything else. */
export class EnvelopeError extends Error {
  readonly code: 'manifest-invalid' | 'signature-invalid';
  constructor(code: EnvelopeError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

const word = /^[a-z][a-z0-9-]{0,31}$/;
const published = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const invalid = (message: string) => new EnvelopeError('manifest-invalid', message);

function jsonObject(bytes: Uint8Array): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** Canonical base64 only: the one encoding of its bytes, padding included. */
function base64(value: unknown, what: string): Uint8Array {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) throw invalid(`Envelope ${what} is not base64.`);
  const binary = atob(value);
  if (btoa(binary) !== value) throw invalid(`Envelope ${what} is not canonical base64.`);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

/** The payload of a signed envelope, once its signature verifies (`verify`) and it is the one `expect` names. */
export function openEnvelope(bytes: Uint8Array, expect: EnvelopeExpect, verify: SignatureCheck): ChannelPayload {
  if (bytes.length > maxEnvelopeBytes) throw invalid('Envelope too large.');
  const envelope = jsonObject(bytes);
  if (!envelope) throw invalid('Envelope is not a JSON object.');
  if (Object.keys(envelope).sort().join(',') !== 'key,payload,signature') throw invalid('Envelope must have key, payload and signature.');
  if (envelope.key !== expect.keyId) throw new EnvelopeError('signature-invalid', 'Envelope is signed with another key.');
  const payloadBytes = base64(envelope.payload, 'payload');
  const signature = base64(envelope.signature, 'signature');
  let good = false;
  try { good = signature.length === 64 && verify(payloadBytes, signature); } catch { /* below */ }
  if (!good) throw new EnvelopeError('signature-invalid', 'Envelope signature does not verify.');
  const payload = jsonObject(payloadBytes);
  if (!payload || !Number.isSafeInteger(payload.schema) || (payload.schema as number) < 1 || typeof payload.kind !== 'string' ||
      !word.test(payload.kind) || typeof payload.version !== 'string' || !releaseVersion.test(payload.version) ||
      typeof payload.published !== 'string' || !published.test(payload.published)) throw invalid('Payload is not a channel payload.');
  if (payload.channel !== expect.channel || payload.kind !== expect.kind || (expect.version !== undefined && payload.version !== expect.version)) {
    throw invalid('Payload is not the one asked for.');
  }
  return payload as ChannelPayload;
}
