// A step asks no one at run time, so the lane key `owner_asks` and the step key `protected_stop` mean nothing: a
// lane that still declares either is refused as an unknown key (WFC-111).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load, type LoadResult } from '../src/workflow/load.ts';
import { CodeUnknownKey, ContractVersion } from '../src/workflow/contract.ts';
import { laneKeys, Properties, stepKeys } from '../src/workflow/registry.ts';

const T = { timeout: 30_000 };

function loadLane(front: string, step: string): LoadResult {
  const root = mkdtempSync(join(tmpdir(), 'pf-core-ask-keys-'));
  try {
    const dir = join(root, 'demo');
    mkdirSync(join(dir, 'steps'), { recursive: true });
    writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: demo\ndescription: test lane demo\n${front}steps:\n  - id: x\n${step}`);
    writeFileSync(join(dir, 'steps', 'x.md'), '---\nname: x\ndescription: test definition x\n---\n\nRun x.\n');
    return load(dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('owner_asks and protected_stop are unknown keys (WFC-111)', T, () => {
  assert.deepEqual(loadLane('owner_asks: true\n', '').errors.map((e) => [e.code, e.path]), [[CodeUnknownKey, 'owner_asks']]);
  assert.deepEqual(loadLane('', '    protected_stop: true\n').errors.map((e) => [e.code, e.path]), [[CodeUnknownKey, 'steps[0](x).protected_stop']]);
  assert.ok(!laneKeys.has('owner_asks') && !Properties.has('owner_asks') && !stepKeys.has('protected_stop'));
});
