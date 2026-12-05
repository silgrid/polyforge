// The TS side of the yaml.v3 differential fuzz (skipped unless
// PF_YAML_FUZZ_OUT names an output of conformance/go/yamlvec's
// TestYAMLFuzzRecords): every fuzz record, and with PF_YAML_FUZZ_TYPED=1
// on the Go side every typed (tAll) vector, compared with the port. A run:
//
//   PF_YAML_FUZZ_GEN=20000 PF_YAML_FUZZ_SEED=7 PF_YAML_FUZZ_TYPED=1 \
//     PF_YAML_FUZZ_IN=/tmp/yaml-fuzz-in.txt PF_YAML_FUZZ_OUT=/tmp/yaml-fuzz-out.json \
//     GOWORK=off go test -count=1 -run TestYAMLFuzzRecords ./conformance/go/yamlvec
//   (cd packages/pf-core && PF_YAML_FUZZ_OUT=/tmp/yaml-fuzz-out.json node --test test/yaml-fuzz.test.ts)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compareRecord, compareTyped, type GoRecord, type TypedVec } from '../src/yaml/conformance.ts';

const out = process.env.PF_YAML_FUZZ_OUT;

test('yaml differential fuzz: the port matches yaml.v3 on every fuzz input', { skip: out ? false : 'PF_YAML_FUZZ_OUT not set' }, () => {
  const file = JSON.parse(readFileSync(out!, 'utf8')) as { records: GoRecord[]; typed?: TypedVec[] };
  const failures: string[] = [];
  file.records.forEach((r, i) => {
    let diffs: string[];
    try {
      diffs = compareRecord(r);
    } catch (e) {
      diffs = [`threw ${(e as Error).stack ?? e}`];
    }
    const tv = file.typed?.[i];
    if (tv !== undefined) {
      // the typed vector's input is the record's: take the exact bytes
      const d = compareTyped(tv, new Uint8Array(Buffer.from(r.in, 'base64')));
      if (d !== null) diffs.push(`typed${d}`);
    }
    if (diffs.length > 0) failures.push(`${r.name} ${r.in}: ${diffs.join(' | ')}`);
  });
  assert.equal(failures.length, 0, `${failures.length}/${file.records.length} fuzz inputs differ:\n${failures.slice(0, 20).join('\n')}`);
});
