// Ed25519 over METHOD\nPATH\nsha256hex(body)\nTIMESTAMP\nMACHINE_ID\nNONCE, sent in the X-PF-* headers. AIHub (Go)
// verifies, so the string must equal Go's: conformance/tables/machinesign*-vectors.json hold both sides to it. The
// nonce is fresh per request, because Ed25519 is deterministic and AIHub refuses a repeat; an empty nonce builds the
// five-line form AIHub still accepts from older hosts, never sent here.
// PATH is the URL path only: query parameters are not covered. A Uint8Array is raw bytes, as a decoded path need not be
// UTF-8. The timestamp is unix seconds.

import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as edSign, type KeyObject } from 'node:crypto';

export const HEADER_MACHINE_ID = 'X-PF-Machine-ID';
export const HEADER_TIMESTAMP = 'X-PF-Timestamp';
export const HEADER_SIGNATURE = 'X-PF-Signature';
export const HEADER_NONCE = 'X-PF-Nonce';

/** Lowercase hex is the one spelling AIHub accepts. */
export function newNonce(): string {
  return randomBytes(16).toString('hex');
}

/** A string stands for its UTF-8 bytes. */
export type GoBytes = string | Uint8Array;

function bytes(v: GoBytes | null | undefined): Buffer {
  if (v == null) return Buffer.alloc(0);
  return typeof v === 'string' ? Buffer.from(v, 'utf8') : Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

function int64(ts: number | bigint): bigint {
  const b = BigInt(ts);
  if (b !== BigInt.asIntN(64, b)) throw new RangeError(`machinesign: timestamp ${b} is not an int64`);
  return b;
}

/** An empty nonce is the five-line form. */
export function canonical(method: GoBytes, path: GoBytes, body: Uint8Array | null | undefined, timestamp: number | bigint, machineID: GoBytes, nonce: string): Buffer {
  const sum = createHash('sha256').update(bytes(body)).digest('hex');
  const nl = Buffer.from('\n');
  const parts = [bytes(method), nl, bytes(path), nl, Buffer.from(sum), nl, Buffer.from(int64(timestamp).toString()), nl, bytes(machineID)];
  if (nonce !== '') parts.push(nl, Buffer.from(nonce, 'utf8'));
  return Buffer.concat(parts);
}

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

/** The machine-key file holds the seed in hex. */
export function privateKeyFromSeed(seed: Uint8Array): KeyObject {
  if (seed.length !== 32) throw new RangeError(`machinesign: an Ed25519 seed is 32 bytes, got ${seed.length}`);
  return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, bytes(seed)]), format: 'der', type: 'pkcs8' });
}

/** The raw 32 bytes; their base64 is the heartbeat's public_key. */
export function publicKeyRaw(key: KeyObject): Buffer {
  const pub = key.type === 'private' ? createPublicKey(key) : key;
  const der = pub.export({ format: 'der', type: 'spki' });
  return der.subarray(der.length - 32);
}

/** In hex. */
export function sign(key: KeyObject, method: GoBytes, path: GoBytes, body: Uint8Array | null | undefined, timestamp: number | bigint, machineID: GoBytes, nonce: string): string {
  return edSign(null, canonical(method, path, body, timestamp, machineID, nonce), key).toString('hex');
}
