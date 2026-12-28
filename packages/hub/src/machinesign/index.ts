// The signed string must equal Go's (conformance/tables/machinesign*-vectors.json). Query parameters are not covered.
// The nonce is fresh per request: Ed25519 is deterministic, and AIHub refuses a repeat.

import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as edSign, type KeyObject } from 'node:crypto';

export const HEADER_MACHINE_ID = 'X-PF-Machine-ID';
export const HEADER_TIMESTAMP = 'X-PF-Timestamp';
export const HEADER_SIGNATURE = 'X-PF-Signature';
export const HEADER_NONCE = 'X-PF-Nonce';

export function newNonce(): string {
  return randomBytes(16).toString('hex');
}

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

export function canonical(method: GoBytes, path: GoBytes, body: Uint8Array | null | undefined, timestamp: number | bigint, machineID: GoBytes, nonce: string): Buffer {
  const sum = createHash('sha256').update(bytes(body)).digest('hex');
  const nl = Buffer.from('\n');
  return Buffer.concat([bytes(method), nl, bytes(path), nl, Buffer.from(sum), nl, Buffer.from(int64(timestamp).toString()), nl, bytes(machineID), nl, bytes(nonce)]);
}

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

export function privateKeyFromSeed(seed: Uint8Array): KeyObject {
  if (seed.length !== 32) throw new RangeError(`machinesign: an Ed25519 seed is 32 bytes, got ${seed.length}`);
  return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, bytes(seed)]), format: 'der', type: 'pkcs8' });
}

export function publicKeyRaw(key: KeyObject): Buffer {
  const pub = key.type === 'private' ? createPublicKey(key) : key;
  const der = pub.export({ format: 'der', type: 'spki' });
  return der.subarray(der.length - 32);
}

export function sign(key: KeyObject, method: GoBytes, path: GoBytes, body: Uint8Array | null | undefined, timestamp: number | bigint, machineID: GoBytes, nonce: string): string {
  return edSign(null, canonical(method, path, body, timestamp, machineID, nonce), key).toString('hex');
}
