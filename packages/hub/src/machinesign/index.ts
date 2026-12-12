// machinesign — the one signing scheme of the cross-machine machine face
// (polyforge#286 dev.29 B3; Go: internal/common/machinesign): Ed25519 over
//
//   METHOD\nPATH\nsha256hex(body)\nTIMESTAMP\nMACHINE_ID\nNONCE
//
// with the four X-PF-* headers; the nonce is fresh per request, so two
// identical requests in one second never sign the same bytes (Ed25519 is
// deterministic and AIHub refuses a repeat). An empty nonce builds the
// five-line form AIHub still verifies from older hosts; this client never
// sends it. The TS pf only signs (the AIHub client);
// AIHub (Go) verifies — its clock window and anti-replay cache are Go's
// alone — so the canonical string is held to Go's by cross-language
// vectors both ways (conformance/tables/machinesign*-vectors.json).
//
// PATH is the URL path only: query parameters are not covered. Strings are
// Go strings — their UTF-8 bytes — and a Uint8Array is a Go string's raw
// bytes (a decoded path need not be UTF-8). Times are unix milliseconds;
// a timestamp is an int64 (number or bigint) of unix seconds.

import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as edSign, type KeyObject } from 'node:crypto';

/** Header names carried by every signed machine-face request. */
export const HEADER_MACHINE_ID = 'X-PF-Machine-ID';
export const HEADER_TIMESTAMP = 'X-PF-Timestamp';
export const HEADER_SIGNATURE = 'X-PF-Signature';
export const HEADER_NONCE = 'X-PF-Nonce';

/** A fresh nonce: 16 random bytes in lowercase hex, the one spelling AIHub accepts. */
export function newNonce(): string {
  return randomBytes(16).toString('hex');
}

/** A Go string: a JS string (its UTF-8 bytes) or raw bytes. */
export type GoBytes = string | Uint8Array;

function bytes(v: GoBytes | null | undefined): Buffer {
  if (v == null) return Buffer.alloc(0);
  return typeof v === 'string' ? Buffer.from(v, 'utf8') : Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

/** strconv.FormatInt of an int64 timestamp. */
function int64(ts: number | bigint): bigint {
  const b = BigInt(ts);
  if (b !== BigInt.asIntN(64, b)) throw new RangeError(`machinesign: timestamp ${b} is not an int64`);
  return b;
}

/** The signed string's bytes (Go's Canonical); an empty nonce is the five-line form. */
export function canonical(method: GoBytes, path: GoBytes, body: Uint8Array | null | undefined, timestamp: number | bigint, machineID: GoBytes, nonce: string): Buffer {
  const sum = createHash('sha256').update(bytes(body)).digest('hex');
  const nl = Buffer.from('\n');
  const parts = [bytes(method), nl, bytes(path), nl, Buffer.from(sum), nl, Buffer.from(int64(timestamp).toString()), nl, bytes(machineID)];
  if (nonce !== '') parts.push(nl, Buffer.from(nonce, 'utf8'));
  return Buffer.concat(parts);
}

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

/** The Ed25519 private key of a 32-byte seed (Go's ed25519.NewKeyFromSeed; the machine-key file holds the seed in hex). */
export function privateKeyFromSeed(seed: Uint8Array): KeyObject {
  if (seed.length !== 32) throw new RangeError(`machinesign: an Ed25519 seed is 32 bytes, got ${seed.length}`);
  return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, bytes(seed)]), format: 'der', type: 'pkcs8' });
}

/** The raw 32 public-key bytes of a private or public Ed25519 key (base64 of them is the heartbeat's public_key). */
export function publicKeyRaw(key: KeyObject): Buffer {
  const pub = key.type === 'private' ? createPublicKey(key) : key;
  const der = pub.export({ format: 'der', type: 'spki' });
  return der.subarray(der.length - 32);
}

/** The hex signature of the canonical string (Go's Sign). */
export function sign(key: KeyObject, method: GoBytes, path: GoBytes, body: Uint8Array | null | undefined, timestamp: number | bigint, machineID: GoBytes, nonce: string): string {
  return edSign(null, canonical(method, path, body, timestamp, machineID, nonce), key).toString('hex');
}
