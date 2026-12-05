// contract-protocol-consts.test.ts — the hand-carried common/protocol constants and api.SessionFingerprint of
// @polyforge/pf-core/contract equal the Go values pinned in conformance/tables/cdedup-protocol-consts.json
// (polyforge#286 dev.29 CDEDUP; a frozen table: its Go writer, conformance/go/cdedupxval, went with the Go pf, GS).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, protocol } from '../src/contract/index.ts';

const table = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'conformance', 'tables', 'cdedup-protocol-consts.json'), 'utf8')) as {
  protocol: Record<string, string>;
  fingerprints: { in: string; out: string }[];
};

test('contract protocol constants: every Go value, and nothing else claims a Go name', { timeout: 5_000 }, () => {
  const ts = protocol as unknown as Record<string, unknown>;
  for (const [name, value] of Object.entries(table.protocol)) assert.equal(ts[name], value, name);
  assert.equal(Object.keys(table.protocol).length, 12);
});

test('contract api.sessionFingerprint: hex(sha256)[:16] as Go computes it', { timeout: 5_000 }, () => {
  assert.ok(table.fingerprints.length >= 5);
  for (const f of table.fingerprints) assert.equal(api.sessionFingerprint(f.in), f.out, JSON.stringify(f.in));
});
