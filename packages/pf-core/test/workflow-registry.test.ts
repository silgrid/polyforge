// The workflow contract registry against the Go pins (polyforge#286 dev.29
// B1, plan-test §3 G2): registryDump() is contract.v<N>.golden byte for byte
// (and its baseline, which nothing pending keeps equal to it), laneSchema()
// is workflows/_schema/workflow-<N>.schema.json byte for byte.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { laneSchema, registryDump, schemaFile, SchemaDir } from './workflow/registry-render.ts';
import { ContractVersion } from '../src/workflow/contract.ts';

const repo = resolve(import.meta.dirname, '..', '..', '..');
const testdata = join(repo, 'internal', 'common', 'workflow', 'testdata');

test('registryDump is contract.v<N>.golden byte for byte', () => {
  assert.equal(registryDump(), readFileSync(join(testdata, `contract.v${ContractVersion}.golden`), 'utf8'));
});

test('registryDump is the baseline while contract-pending.md registers nothing', () => {
  const pending = readFileSync(join(repo, 'internal', 'common', 'workflow', 'contract-pending.md'), 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('## '));
  const baseline = readFileSync(join(testdata, 'contract.baseline.golden'), 'utf8');
  // a registered incompatible change keeps the last bump's baseline: the Go pin judges the difference
  if (pending.length > 0) assert.notEqual(registryDump(), baseline, 'an entry is registered but the registry did not change');
  else assert.equal(registryDump(), baseline);
});

test('laneSchema is workflows/_schema/workflow-<N>.schema.json byte for byte', () => {
  assert.equal(laneSchema(), readFileSync(join(repo, 'workflows', SchemaDir, schemaFile(ContractVersion)), 'utf8'));
});
