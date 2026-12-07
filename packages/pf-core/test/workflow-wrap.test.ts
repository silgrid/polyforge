// The lane key `wrap` (the lane's wrap step, run while the work item wraps up): loaded on the lane's last step;
// refused anywhere else, on a gate, on a step that may be skipped, and on a second step.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load, type LoadResult } from '../src/workflow/load.ts';
import { ContractVersion } from '../src/workflow/contract.ts';

const T = { timeout: 30_000 };

function loadLane(front: string): LoadResult {
  const root = mkdtempSync(join(tmpdir(), 'pf-core-wrap-'));
  try {
    const dir = join(root, 'demo');
    mkdirSync(join(dir, 'steps'), { recursive: true });
    writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: demo\ndescription: test lane demo\n${front}`);
    for (const id of ['build', 'review', 'wrap', 'more']) writeFileSync(join(dir, 'steps', id + '.md'), `---\nname: ${id}\ndescription: test definition ${id}\n---\n\nRun ${id}.\n`);
    return load(dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const defects = (r: LoadResult) => r.errors.map((e) => `${e.code} ${e.path}: ${e.message}`);

test('wrap on the last step: loaded', T, () => {
  const r = loadLane('steps:\n  - id: build\n  - id: wrap\n    wrap: true\n');
  assert.deepEqual(defects(r), []);
  assert.equal(r.lane!.steps[1]!.wrap, true);
  assert.equal(r.lane!.steps[0]!.wrap, false);
});

test('wrap refused before the last step, on a gate, on a step that may be skipped, and twice', T, () => {
  for (const [front, path, why] of [
    ['steps:\n  - id: wrap\n    wrap: true\n  - id: more\n', 'steps[0](wrap).wrap', "not the lane's last step"],
    ['max_rewinds: 1\nsteps:\n  - id: build\n  - id: wrap\n    wrap: true\n    gate: true\n    on_fail: { target: build }\n', 'steps[1](wrap).wrap', 'it is a gate'],
    ['steps:\n  - id: build\n  - id: wrap\n    wrap: true\n    skippable: true\n', 'steps[1](wrap).wrap', 'may be skipped'],
    ['steps:\n  - id: wrap\n    wrap: true\n  - id: more\n    wrap: true\n', 'steps[1](more).wrap', 'already the lane\'s wrap step'],
  ] as const) {
    const got = defects(loadLane(front)).filter((d) => d.includes('.wrap:'));
    assert.ok(got.some((d) => d.startsWith('WFC-112 ' + path) && d.includes(why)), `${path}: ${got.join('; ')} (want WFC-112 naming ${why})`);
  }
});
