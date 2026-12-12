// machinesign: Go signs, TS signs the same (conformance/tables/machinesign-vectors.json,
// written by conformance/go/machinesignvec); TS signs, Go checks
// (conformance/tables/machinesign-ts-vectors.json, written by
// scripts/gen-b3-vectors.ts and verified by the same Go package). Verifying
// is AIHub's (Go) alone.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  canonical,
  HEADER_MACHINE_ID,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  newNonce,
  privateKeyFromSeed,
  publicKeyRaw,
  sign,
} from '../src/machinesign/index.ts';
import { repoRoot } from '../../contract/scripts/gen-contract.ts';
import { machinesignTSVectors, tsVectorPath } from '../../pf-core/scripts/gen-b3-vectors.ts';

const file = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'machinesign-vectors.json'), 'utf8'));
const b = (s: string) => Buffer.from(s, 'base64');

test('machinesign: constants are Go’s', () => {
  const c = file.constants;
  assert.deepEqual([HEADER_MACHINE_ID, HEADER_TIMESTAMP, HEADER_SIGNATURE, HEADER_NONCE], [c.header_machine_id, c.header_timestamp, c.header_signature, c.header_nonce]);
  const n = newNonce();
  assert.match(n, new RegExp(`^[0-9a-f]{${c.nonce_len}}$`));
  assert.notEqual(newNonce(), n);
});

test('machinesign: Go-signed vectors — same key, canonical string and signature', () => {
  assert.ok(file.sign.length >= 10);
  assert.ok(file.sign.some((v: { nonce?: string }) => v.nonce) && file.sign.some((v: { nonce?: string }) => !v.nonce), 'both forms are covered');
  for (const v of file.sign) {
    const key = privateKeyFromSeed(Buffer.from(v.seed_hex, 'hex'));
    assert.equal(publicKeyRaw(key).toString('hex'), v.public_hex);
    assert.equal(publicKeyRaw(key).toString('base64'), v.public_b64);
    const ts = BigInt(v.timestamp);
    const path = b(v.path_b64);
    const body = b(v.body_b64);
    assert.equal(canonical(v.method, path, body, ts, v.machine_id, v.nonce ?? '').toString('base64'), v.canonical_b64, `canonical ${v.method}`);
    assert.equal(sign(key, v.method, path, body, ts, v.machine_id, v.nonce ?? ''), v.signature, `signature ${v.method}`);
  }
});

test('machinesign: the TS-signed vector file is current (Go verifies it: conformance/go/machinesignvec)', () => {
  assert.equal(readFileSync(tsVectorPath, 'utf8'), machinesignTSVectors(), 'run node packages/pf-core/scripts/gen-b3-vectors.ts');
});

test('machinesign: a seed of the wrong size and a timestamp outside int64 are refused', () => {
  assert.throws(() => privateKeyFromSeed(Buffer.alloc(31)), RangeError);
  assert.throws(() => canonical('GET', '/', null, 2n ** 63n, 'm', ''), RangeError);
});
