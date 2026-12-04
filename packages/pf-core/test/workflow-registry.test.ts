// The workflow contract registry against the Go pins (polyforge#286 dev.29
// B1, plan-test §3 G2): registryDump() is contract.v1.golden byte for byte
// (and its baseline, which nothing pending keeps equal to it), laneSchema()
// is workflows/_schema/workflow-1.schema.json byte for byte.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { registryDump } from '../src/workflow/registry.ts';
import { laneSchema, schemaFile, SchemaDir } from '../src/workflow/schema.ts';
import { ContractVersion } from '../src/workflow/contract.ts';

const repo = resolve(import.meta.dirname, '..', '..', '..');
const testdata = join(repo, 'internal', 'common', 'workflow', 'testdata');

test('registryDump is contract.v1.golden byte for byte', () => {
  assert.equal(registryDump(), readFileSync(join(testdata, `contract.v${ContractVersion}.golden`), 'utf8'));
});

test('registryDump is the baseline (contract-pending.md registers nothing)', () => {
  assert.equal(registryDump(), readFileSync(join(testdata, 'contract.baseline.golden'), 'utf8'));
});

test('laneSchema is workflows/_schema/workflow-1.schema.json byte for byte', () => {
  assert.equal(laneSchema(), readFileSync(join(repo, 'workflows', SchemaDir, schemaFile(ContractVersion)), 'utf8'));
});
