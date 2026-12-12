// gen-b3-vectors.ts — the TS side of the machine signature's cross-language
// vectors (polyforge#286 dev.29 B3): the TS port signs a fixed, generated
// set of requests and writes conformance/tables/machinesign-ts-vectors.json;
// conformance/go/machinesignvec verifies every entry with Go's machinesign
// (TestTSSignedVectorsVerifyInGo), and packages/hub/test/machinesign.test.ts pins the
// file to what this generator answers.
//
//   node packages/pf-core/scripts/gen-b3-vectors.ts          write the file
//   node packages/pf-core/scripts/gen-b3-vectors.ts --check  exit 1 when stale

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonical, privateKeyFromSeed, publicKeyRaw, sign } from '../../hub/src/machinesign/index.ts';
import { repoRoot } from '../../contract/scripts/gen-contract.ts';

export const tsVectorPath = join(repoRoot, 'conformance', 'tables', 'machinesign-ts-vectors.json');

/** A deterministic byte stream: sha256 chained over a label. */
function stream(label: string, n: number): Buffer {
  const out: Buffer[] = [];
  let block = createHash('sha256').update(label).digest();
  let len = 0;
  while (len < n) {
    out.push(block);
    len += block.length;
    block = createHash('sha256').update(block).digest();
  }
  return Buffer.concat(out).subarray(0, n);
}

const METHODS = ['GET', 'POST', 'PATCH', 'DELETE', 'PUT', 'get', ''];
const SEGMENTS = ['api', 'v1', 'work-items', 'task#1', '项目', 'a b', '%2F', 'é', '😀', 'machines', 'heartbeat', '..', ''];
const IDS = ['m1', 'mach_7f3a', 'machine-é', '', 'a'.repeat(64), '机器-1'];
const TIMESTAMPS = [0n, 1n, -1n, 1_764_800_000n, 9_007_199_254_740_993n, -(2n ** 63n), 2n ** 63n - 1n, 4_102_444_800n];

/** The generated request set and the TS port's canonical string and signature of each. */
export function machinesignTSVectors(): string {
  const signed = [];
  // 0–63 the five-line form (no nonce), 64–79 the nonce form
  for (let i = 0; i < 80; i++) {
    const r = stream(`pf286-b3-ts-vector-${i}`, 64);
    const seed = stream(`pf286-b3-ts-seed-${i % 5}`, 32);
    const key = privateKeyFromSeed(seed);
    const method = METHODS[r[0]! % METHODS.length]!;
    let path = '';
    for (let k = 0; k < 1 + (r[1]! % 5); k++) path += '/' + SEGMENTS[r[2 + k]! % SEGMENTS.length]!;
    const pathBytes = i % 16 === 7 ? Buffer.concat([Buffer.from(path), Buffer.from([0xff, 0xc3])]) : Buffer.from(path);
    const body = i % 9 === 0 ? Buffer.alloc(0) : stream(`pf286-b3-ts-body-${i}`, r[10]! * (1 + (r[11]! % 4)));
    const ts = i < TIMESTAMPS.length ? TIMESTAMPS[i]! : 1_700_000_000n + BigInt(r.readUInt32BE(12));
    const machineID = IDS[r[16]! % IDS.length]!;
    const nonce = i < 64 ? '' : stream(`pf286-b3-ts-nonce-${i}`, 16).toString('hex');
    signed.push({
      seed_hex: seed.toString('hex'),
      public_hex: publicKeyRaw(key).toString('hex'),
      method,
      path_b64: pathBytes.toString('base64'),
      body_b64: body.toString('base64'),
      timestamp: ts.toString(),
      machine_id: machineID,
      nonce,
      canonical_b64: canonical(method, pathBytes, body, ts, machineID, nonce).toString('base64'),
      signature: sign(key, method, pathBytes, body, ts, machineID, nonce),
    });
  }
  return (
    JSON.stringify(
      {
        comment:
          'the TS port of internal/common/machinesign signing a generated request set; conformance/go/machinesignvec verifies each in Go; regenerate: node packages/pf-core/scripts/gen-b3-vectors.ts',
        signed,
      },
      null,
      1,
    ) + '\n'
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = machinesignTSVectors();
  if (process.argv.includes('--check')) {
    let cur = '';
    try {
      cur = readFileSync(tsVectorPath, 'utf8');
    } catch {}
    if (cur !== text) {
      process.stderr.write(`${tsVectorPath} is stale: run node packages/pf-core/scripts/gen-b3-vectors.ts\n`);
      process.exit(1);
    }
  } else {
    writeFileSync(tsVectorPath, text);
  }
}
