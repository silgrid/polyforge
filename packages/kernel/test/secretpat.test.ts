// secretpat: conformance/tables/secretpat-vectors.json (written by Go, see
// conformance/go/secretpatvec) replayed through the TS port — the same
// inputs hit the same first pattern and mask to the same text.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { mask, PATTERNS } from '../src/secretpat/index.ts';

/** The first matching pattern's name, or null for clean text (Go's Scan; no production caller). */
function scan(text: string): string | null {
  for (const p of PATTERNS) if (p.re.test(text)) return p.name;
  return null;
}
const repoRoot = resolve(import.meta.dirname, '../../..');

interface Vec {
  in: string;
  hit: boolean;
  name: string;
  mask: string;
}

const file = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'secretpat-vectors.json'), 'utf8')) as {
  patterns: string[];
  vectors: Vec[];
};

test('secretpat: the pattern names and scan order are Go’s', () => {
  assert.deepEqual(PATTERNS.map((p) => p.name), file.patterns.map((p) => p.split(' ')[0]));
});

test('secretpat: Scan and Mask agree with Go on every vector', () => {
  assert.ok(file.vectors.length >= 100, `only ${file.vectors.length} vectors`);
  const bad: string[] = [];
  for (const v of file.vectors) {
    const got = scan(v.in);
    const want = v.hit ? v.name : null;
    if (got !== want) bad.push(`scan ${JSON.stringify(v.in)}: got ${got}, want ${want}`);
    const m = mask(v.in);
    if (m !== v.mask) bad.push(`mask ${JSON.stringify(v.in)}:\n  got  ${JSON.stringify(m)}\n  want ${JSON.stringify(v.mask)}`);
  }
  assert.deepEqual(bad, []);
});

test('secretpat: scan and mask hold no state between calls', () => {
  const s = 'key key_ABCDEFGHIJKL and https://u:p@h';
  assert.equal(scan(s), 'polyforge_short_key');
  assert.equal(scan(s), 'polyforge_short_key');
  assert.equal(mask(s), mask(s));
});
