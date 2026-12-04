// The yaml.v3 port against yaml.v3 itself: every record of
// conformance/tables/yaml-vectors.json (written by Go, see
// conformance/go/yamlvec) rebuilt from the TS port and compared field by
// field — node trees with every Node field, Decoder sequences, error and
// panic texts, Node.Decode per scalar, and Unmarshal into a struct, a
// map[string]interface{} and an interface{} with Go's dynamic types — and
// every "typed" vector: Unmarshal into richer Go types, declared as type
// descriptors in src/yaml/conformance.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareRecord, compareTyped, type GoRecord, type TypedVec } from '../src/yaml/conformance.ts';
import { repoRoot } from '../scripts/gen-contract.ts';

const file = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'yaml-vectors.json'), 'utf8')) as {
  records: GoRecord[];
  typed: TypedVec[];
};

test('yaml vectors: every record of conformance/tables/yaml-vectors.json', () => {
  const classes = new Map<string, number>();
  const failures: string[] = [];
  for (const r of file.records) {
    classes.set(r.class, (classes.get(r.class) ?? 0) + 1);
    let diffs: string[];
    try {
      diffs = compareRecord(r);
    } catch (e) {
      diffs = [`threw ${(e as Error).stack ?? e}`];
    }
    if (diffs.length > 0) failures.push(`${r.class} ${r.name}: ${diffs.join(' | ')}`);
  }
  assert.ok((classes.get('hand') ?? 0) >= 300, 'hand-written vectors present');
  assert.ok((classes.get('repo') ?? 0) >= 30, 'repo vectors present');
  assert.ok((classes.get('mut') ?? 0) >= 500, 'mutation vectors present');
  assert.equal(failures.length, 0, `${failures.length}/${file.records.length} records differ:\n${failures.slice(0, 40).join('\n')}`);
});

test('yaml vectors: typed decoding (descriptors) as yaml.v3 decodes the same Go types', () => {
  assert.ok(file.typed.length >= 40, 'typed vectors present');
  const failures: string[] = [];
  for (const tv of file.typed) {
    const d = compareTyped(tv);
    if (d !== null) failures.push(`${tv.type} ${JSON.stringify(tv.in)}${tv.known ? ' (KnownFields)' : ''}: ${d}`);
  }
  assert.equal(failures.length, 0, `${failures.length}/${file.typed.length} typed vectors differ:\n${failures.join('\n')}`);
});
