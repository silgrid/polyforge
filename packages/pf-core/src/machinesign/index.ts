// machinesign — the one signing scheme of the cross-machine machine face
// (polyforge#286 dev.29 B3; Go: internal/common/machinesign): Ed25519 over
//
//   METHOD\nPATH\nsha256hex(body)\nTIMESTAMP\nMACHINE_ID
//
// with the three X-PF-* headers, a ±300 s clock window and a bounded
// anti-replay cache (512 live entries per bucket, 600 s TTL; an unexpired
// entry is never evicted). The TS pf signs (the AIHub client); AIHub (Go)
// verifies, so the canonical string is held to Go's by cross-language
// vectors both ways (conformance/tables/machinesign*-vectors.json).
//
// PATH is the URL path only: query parameters are not covered. Strings are
// Go strings — their UTF-8 bytes — and a Uint8Array is a Go string's raw
// bytes (a decoded path need not be UTF-8). Times are unix milliseconds;
// a timestamp is an int64 (number or bigint) of unix seconds.

import { createHash, createPrivateKey, createPublicKey, sign as edSign, verify as edVerify, type KeyObject } from 'node:crypto';
import { goTrimSpace } from '../capsule/gotext.ts';

/** Header names carried by every signed machine-face request. */
export const HEADER_MACHINE_ID = 'X-PF-Machine-ID';
export const HEADER_TIMESTAMP = 'X-PF-Timestamp';
export const HEADER_SIGNATURE = 'X-PF-Signature';

/** The accepted clock skew (seconds, either direction). */
export const WINDOW = 300;

/** Per-bucket replay quota and the entry TTL (Go's ReplayQuota, ReplayTTL). */
export const REPLAY_QUOTA = 512;
export const REPLAY_TTL_MS = 600_000;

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

/** The signed string's bytes (Go's Canonical). */
export function canonical(method: GoBytes, path: GoBytes, body: Uint8Array | null | undefined, timestamp: number | bigint, machineID: GoBytes): Buffer {
  const sum = createHash('sha256').update(bytes(body)).digest('hex');
  const nl = Buffer.from('\n');
  return Buffer.concat([bytes(method), nl, bytes(path), nl, Buffer.from(sum), nl, Buffer.from(int64(timestamp).toString()), nl, bytes(machineID)]);
}

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

/** The Ed25519 private key of a 32-byte seed (Go's ed25519.NewKeyFromSeed; the machine-key file holds the seed in hex). */
export function privateKeyFromSeed(seed: Uint8Array): KeyObject {
  if (seed.length !== 32) throw new RangeError(`machinesign: an Ed25519 seed is 32 bytes, got ${seed.length}`);
  return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, bytes(seed)]), format: 'der', type: 'pkcs8' });
}

/** The Ed25519 public key of 32 raw bytes. */
export function publicKeyFromRaw(raw: Uint8Array): KeyObject {
  if (raw.length !== 32) throw new RangeError(`machinesign: an Ed25519 public key is 32 bytes, got ${raw.length}`);
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519, bytes(raw)]), format: 'der', type: 'spki' });
}

/** The raw 32 public-key bytes of a private or public Ed25519 key (base64 of them is the heartbeat's public_key). */
export function publicKeyRaw(key: KeyObject): Buffer {
  const pub = key.type === 'private' ? createPublicKey(key) : key;
  const der = pub.export({ format: 'der', type: 'spki' });
  return der.subarray(der.length - 32);
}

/** The hex signature of the canonical string (Go's Sign). */
export function sign(key: KeyObject, method: GoBytes, path: GoBytes, body: Uint8Array | null | undefined, timestamp: number | bigint, machineID: GoBytes): string {
  return edSign(null, canonical(method, path, body, timestamp, machineID), key).toString('hex');
}

/** Whether timestamp is inside the ±WINDOW of now (Go's VerifyTimestamp, int64 arithmetic included). */
export function verifyTimestamp(nowMs: number, timestamp: number | bigint): boolean {
  let delta = BigInt.asIntN(64, BigInt(Math.floor(nowMs / 1000)) - int64(timestamp));
  if (delta < 0n) delta = BigInt.asIntN(64, -delta);
  return delta <= BigInt(WINDOW);
}

/** encoding/hex.DecodeString: an even run of hex digits, else null. */
function decodeHex(s: string): Buffer | null {
  return s.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(s) ? Buffer.from(s, 'hex') : null;
}

/**
 * Checks the signature, the timestamp window and (with a cache) the replay
 * set (Go's Verify): a replay is a valid signature seen before in the
 * bucket of the machine id; nothing is recorded for a refused signature.
 */
export function verify(
  publicKey: KeyObject | Uint8Array,
  nowMs: number,
  method: GoBytes,
  path: GoBytes,
  body: Uint8Array | null | undefined,
  timestamp: number | bigint,
  machineID: string,
  signatureHex: string,
  replay?: ReplayCache | null,
): boolean {
  if (!verifyTimestamp(nowMs, timestamp)) return false;
  const sig = decodeHex(goTrimSpace(signatureHex));
  if (sig === null || sig.length !== 64) return false;
  const key = publicKey instanceof Uint8Array ? publicKeyFromRaw(publicKey) : publicKey;
  if (!edVerify(null, canonical(method, path, body, timestamp, machineID), key, sig)) return false;
  if (replay && replay.check(nowMs, machineID, signatureHex) !== ReplayVerdict.Fresh) return false;
  return true;
}

/** ReplayCache.check's answer (Go's ReplayVerdict values). */
export const ReplayVerdict = { Fresh: 0, Duplicate: 1, OverQuota: 2 } as const;
export type ReplayVerdict = (typeof ReplayVerdict)[keyof typeof ReplayVerdict];

/**
 * The in-memory anti-replay set (Go's ReplayCache): one bucket per key
 * (AIHub: machine id × signed-route lane), so one bucket's flood never
 * flushes another's entry. Only entries older than the TTL are pruned;
 * every check prunes its own bucket and all buckets are swept at most once
 * per TTL; an emptied bucket is dropped.
 */
export class ReplayCache {
  readonly #seen = new Map<string, Map<string, number>>();
  readonly #quota: number;
  readonly #ttlMs: number;
  #lastSweep = Number.NEGATIVE_INFINITY;

  constructor(quota = REPLAY_QUOTA, ttlMs = REPLAY_TTL_MS) {
    this.#quota = quota > 0 ? quota : REPLAY_QUOTA;
    this.#ttlMs = ttlMs > 0 ? ttlMs : REPLAY_TTL_MS;
  }

  /** The signature's verdict in bucket, recorded when fresh. */
  check(nowMs: number, bucket: string, signatureHex: string): ReplayVerdict {
    const cutoff = nowMs - this.#ttlMs;
    if (!(nowMs < this.#lastSweep + this.#ttlMs)) {
      for (const id of [...this.#seen.keys()]) this.#prune(id, cutoff);
      this.#lastSweep = nowMs;
    } else {
      this.#prune(bucket, cutoff);
    }
    const entries = this.#seen.get(bucket);
    if (entries?.has(signatureHex)) return ReplayVerdict.Duplicate;
    if ((entries?.size ?? 0) >= this.#quota) return ReplayVerdict.OverQuota;
    if (entries) entries.set(signatureHex, nowMs);
    else this.#seen.set(bucket, new Map([[signatureHex, nowMs]]));
    return ReplayVerdict.Fresh;
  }

  /** Live entries of a bucket (diagnostics and tests). */
  size(bucket: string): number {
    return this.#seen.get(bucket)?.size ?? 0;
  }

  /** Buckets holding entries (diagnostics and tests). */
  buckets(): number {
    return this.#seen.size;
  }

  #prune(bucket: string, cutoff: number): void {
    const entries = this.#seen.get(bucket);
    if (!entries) return;
    for (const [sig, at] of entries) if (at < cutoff) entries.delete(sig);
    if (entries.size === 0) this.#seen.delete(bucket);
  }
}

/** A small diagnostic used in error details (Go's Describe). */
export function describe(method: string, path: string, machineID: string): string {
  return `${method} ${path} machine=${machineID}`;
}
