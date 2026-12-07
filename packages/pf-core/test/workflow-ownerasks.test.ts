// The lane key `owner_asks`: whether a step of the lane may put a question to the owner at run time. Undeclared is
// false, so a lane takes no run-time questions unless it says so.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load, type LoadResult } from '../src/workflow/load.ts';
import { CodeInvalidValue, ContractVersion } from '../src/workflow/contract.ts';
import { laneKeys, Properties } from '../src/workflow/registry.ts';

const T = { timeout: 30_000 };

function loadLane(front: string): LoadResult {
  const root = mkdtempSync(join(tmpdir(), 'pf-core-owner-asks-'));
  try {
    const dir = join(root, 'demo');
    mkdirSync(join(dir, 'steps'), { recursive: true });
    writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: demo\ndescription: test lane demo\n${front}steps:\n  - id: x\n`);
    writeFileSync(join(dir, 'steps', 'x.md'), '---\nname: x\ndescription: test definition x\n---\n\nRun x.\n');
    return load(dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('owner_asks: undeclared is false, true and false load as written', T, () => {
  for (const [front, want] of [['', false], ['owner_asks: true\n', true], ['owner_asks: false\n', false]] as const) {
    const r = loadLane(front);
    assert.deepEqual(r.errors, [], front);
    assert.equal(r.lane?.ownerAsks, want, front);
  }
});

test('owner_asks: a value that is no boolean is WFC-112', T, () => {
  const r = loadLane('owner_asks: "yes"\n');
  assert.deepEqual(r.errors.map((e) => [e.code, e.path]), [[CodeInvalidValue, 'owner_asks']]);
});

test('owner_asks is a registered lane key with its semantics row', T, () => {
  assert.ok(laneKeys.has('owner_asks'));
  assert.ok(Properties.has('owner_asks'));
});
