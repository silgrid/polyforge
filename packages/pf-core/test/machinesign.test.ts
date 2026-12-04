// machinesign: Go signs, TS checks (conformance/tables/machinesign-vectors.json,
// written by conformance/go/machinesignvec); TS signs, Go checks
// (conformance/tables/machinesign-ts-vectors.json, written by
// scripts/gen-b3-vectors.ts and verified by the same Go package); and Go's
// own unit tests of the replay cache, ported.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import {
  canonical,
  describe as describeReq,
  HEADER_MACHINE_ID,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  privateKeyFromSeed,
  publicKeyFromRaw,
  publicKeyRaw,
  REPLAY_QUOTA,
  REPLAY_TTL_MS,
  ReplayCache,
  ReplayVerdict,
  sign,
  verify,
  verifyTimestamp,
  WINDOW,
} from '../src/machinesign/index.ts';
import { repoRoot } from '../scripts/gen-contract.ts';
import { machinesignTSVectors, tsVectorPath } from '../scripts/gen-b3-vectors.ts';

const file = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'machinesign-vectors.json'), 'utf8'));
const b = (s: string) => Buffer.from(s, 'base64');

test('machinesign: constants are Go’s', () => {
  const c = file.constants;
  assert.deepEqual(
    [HEADER_MACHINE_ID, HEADER_TIMESTAMP, HEADER_SIGNATURE, WINDOW, REPLAY_QUOTA, REPLAY_TTL_MS / 1000],
    [c.header_machine_id, c.header_timestamp, c.header_signature, c.window, c.replay_quota, c.replay_ttl_seconds],
  );
  assert.deepEqual([ReplayVerdict.Fresh, ReplayVerdict.Duplicate, ReplayVerdict.OverQuota], [c.replay_fresh, c.replay_duplicate, c.replay_over_quota]);
});

test('machinesign: Go-signed vectors — same key, canonical string and signature', () => {
  assert.ok(file.sign.length >= 10);
  for (const v of file.sign) {
    const key = privateKeyFromSeed(Buffer.from(v.seed_hex, 'hex'));
    assert.equal(publicKeyRaw(key).toString('hex'), v.public_hex);
    assert.equal(publicKeyRaw(key).toString('base64'), v.public_b64);
    const ts = BigInt(v.timestamp);
    const path = b(v.path_b64);
    const body = b(v.body_b64);
    assert.equal(canonical(v.method, path, body, ts, v.machine_id).toString('base64'), v.canonical_b64, `canonical ${v.method}`);
    assert.equal(sign(key, v.method, path, body, ts, v.machine_id), v.signature, `signature ${v.method}`);
    const pub = publicKeyFromRaw(Buffer.from(v.public_hex, 'hex'));
    if (ts >= -(2n ** 40n) && ts <= 2n ** 40n) {
      assert.ok(verify(pub, Number(ts) * 1000, v.method, path, body, ts, v.machine_id, v.signature), `verify ${v.method}`);
    }
  }
});

test('machinesign: Verify agrees with Go on every refusal', () => {
  for (const v of file.verify) {
    const got = verify(Buffer.from(v.public_hex, 'hex'), Number(v.now_ms), v.method, b(v.path_b64), b(v.body_b64), BigInt(v.timestamp), v.machine_id, v.signature);
    assert.equal(got, v.want, v.name);
  }
});

test('machinesign: VerifyTimestamp agrees with Go (int64 arithmetic included)', () => {
  for (const v of file.window) assert.equal(verifyTimestamp(Number(v.now_ms), BigInt(v.timestamp)), v.want, `${v.now_ms} ${v.timestamp}`);
});

test('machinesign: the plan-pinned replay cache answers Go’s verdict sequence', () => {
  const cache = new ReplayCache();
  const got = file.replay.map((s: { at_ms: string; bucket: string; signature: string }) => cache.check(Number(s.at_ms), s.bucket, s.signature));
  assert.deepEqual(got, file.replay.map((s: { want: number }) => s.want));
});

test('machinesign: Describe', () => {
  for (const v of file.describe) assert.equal(describeReq(v.method, v.path, v.machine_id), v.want);
});

test('machinesign: the TS-signed vector file is current (Go verifies it: conformance/go/machinesignvec)', () => {
  assert.equal(readFileSync(tsVectorPath, 'utf8'), machinesignTSVectors(), 'run node packages/pf-core/scripts/gen-b3-vectors.ts');
});

// ---- Go's machinesign_test.go, ported --------------------------------------

test('machinesign: sign, verify, window and replay (TestSignVerifyWindowAndReplay)', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const now = 1_700_000_000_000;
  const body = Buffer.from('{"x":1}');
  const sig = sign(privateKey, 'POST', '/api/v1/x', body, now / 1000, 'm1');
  const cache = new ReplayCache();
  assert.ok(verify(publicKey, now, 'POST', '/api/v1/x', body, now / 1000, 'm1', sig, cache), 'valid signature refused');
  assert.ok(!verify(publicKey, now, 'POST', '/api/v1/x', body, now / 1000, 'm1', sig, cache), 'replay accepted');
  assert.ok(!verify(publicKey, now, 'POST', '/api/v1/x', body, now / 1000 - WINDOW - 1, 'm1', sig), 'stale timestamp accepted');
  assert.ok(!verify(publicKey, now, 'POST', '/api/v1/x', body, now / 1000 + WINDOW + 1, 'm1', sig), 'future timestamp accepted');
  const other = generateKeyPairSync('ed25519').publicKey;
  assert.ok(!verify(other, now, 'POST', '/api/v1/x', body, now / 1000, 'm1', sig), 'wrong key accepted');
  assert.ok(!verify(publicKey, now, 'GET', '/api/v1/x', body, now / 1000, 'm1', sig), 'method mismatch accepted');
});

test('machinesign: only expired entries are pruned (TestReplayCachePrunesOnlyExpiredEntries)', () => {
  const c = new ReplayCache(4, 60_000);
  const now = 1_700_000_000_000;
  assert.equal(c.check(now, 'm', 'a'), ReplayVerdict.Fresh);
  assert.equal(c.check(now + 90_000, 'm', 'b'), ReplayVerdict.Fresh);
  assert.equal(c.check(now + 61_000, 'm', 'a'), ReplayVerdict.Fresh, 'expired entry not pruned');
  assert.equal(c.check(now + 90_000, 'm', 'b'), ReplayVerdict.Duplicate, 'an unexpired entry was evicted');
  const c3 = new ReplayCache(4, 60_000);
  c3.check(now, 'gone', 'x');
  assert.equal(c3.check(now + 61_000, 'gone', 'y'), ReplayVerdict.Fresh);
  assert.equal(c3.size('gone'), 1, 'the pruned bucket holds only the live entry');
});

test('machinesign: per-bucket quota and recovery (TestReplayCachePerMachineQuotaAndRecovery)', () => {
  const c = new ReplayCache(2, 60_000);
  const now = 1_700_000_000_000;
  assert.equal(c.check(now, 'm1', 'a'), ReplayVerdict.Fresh);
  assert.equal(c.check(now, 'm1', 'b'), ReplayVerdict.Fresh);
  assert.equal(c.check(now, 'm1', 'c'), ReplayVerdict.OverQuota);
  assert.equal(c.check(now, 'm2', 'z'), ReplayVerdict.Fresh, 'another bucket is unaffected');
  assert.equal(c.check(now, 'm1', 'a'), ReplayVerdict.Duplicate);
  assert.equal(c.check(now + 61_000, 'm1', 'c'), ReplayVerdict.Fresh, 'the bucket recovers once its own entries expire');
});

test('machinesign: idle buckets are swept once per TTL', () => {
  const c = new ReplayCache(4, 60_000);
  const now = 1_700_000_000_000;
  c.check(now, 'idle', 'x');
  c.check(now + 1, 'busy', 'y');
  assert.equal(c.buckets(), 2);
  c.check(now + 30_000, 'busy', 'z');
  assert.equal(c.buckets(), 2, 'no sweep inside the TTL');
  c.check(now + 61_000, 'busy', 'w');
  assert.equal(c.size('idle'), 0, 'the idle bucket is swept after a TTL');
  assert.equal(c.buckets(), 1);
});

test('machinesign: a seed and a public key of the wrong size are refused', () => {
  assert.throws(() => privateKeyFromSeed(Buffer.alloc(31)), RangeError);
  assert.throws(() => publicKeyFromRaw(Buffer.alloc(33)), RangeError);
  assert.throws(() => canonical('GET', '/', null, 2n ** 63n, 'm'), RangeError);
});

test('machinesign: the sweep runs once now reaches the last sweep plus the TTL', () => {
  const c = new ReplayCache(4, 60_000);
  c.check(0, 'idle', 'x'); // the first check sweeps: last sweep 0
  c.check(60_000, 'b', '1'); // a TTL since: sweeps again (cutoff 0 keeps idle's entry at 0); last sweep 60 000
  c.check(60_001, 'b', '2'); // inside the new TTL: only b is pruned
  assert.equal(c.size('idle'), 1, 'a sweep ran inside the TTL');
});
