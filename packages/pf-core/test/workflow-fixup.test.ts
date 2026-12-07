// The lane keys `fixup_only` (a step that runs only after the gate right before it hands off fixup) and
// `record_proof` (a step's one record check, no {repo}): where the loader accepts them and what it refuses.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load, type LoadResult } from '../src/workflow/load.ts';
import { ContractVersion } from '../src/workflow/contract.ts';

const T = { timeout: 30_000 };

function loadLane(front: string, ids: string[]): LoadResult {
  const root = mkdtempSync(join(tmpdir(), 'pf-core-fixup-'));
  try {
    const dir = join(root, 'demo');
    mkdirSync(join(dir, 'steps'), { recursive: true });
    writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: demo\ndescription: test lane demo\n${front}`);
    for (const id of ids) writeFileSync(join(dir, 'steps', id + '.md'), `---\nname: ${id}\ndescription: test definition ${id}\n---\n\nRun ${id}.\n`);
    return load(dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const defects = (r: LoadResult) => r.errors.map((e) => `${e.code} ${e.path}: ${e.message}`);
const ids = ['build', 'review', 'fixup', 'sync'];
const lane = (review: string, fixup: string) =>
  `max_rewinds: 2\nsteps:\n  - id: build\n  - id: review\n${review}  - id: fixup\n${fixup}  - id: sync\n`;
const gate = '    gate: true\n    on_fail: { target: build }\n';

test('fixup_only after a gate, itself a gate: loaded', T, () => {
  const r = loadLane(lane(gate, gate + '    fixup_only: true\n'), ids);
  assert.deepEqual(defects(r), []);
  assert.equal(r.lane!.steps[2]!.fixupOnly, true);
  assert.equal(r.lane!.steps[1]!.fixupOnly, false);
});

test('fixup_only refused after a step that is no gate, and on a step that is no gate', T, () => {
  const a = defects(loadLane(lane('', gate + '    fixup_only: true\n'), ids));
  assert.equal(a.length, 1, a.join('\n'));
  assert.match(a[0]!, /^WFC-112 steps\[2\]\(fixup\)\.fixup_only: .*no gate declaring on_fail: nothing hands off fixup/);
  const b = defects(loadLane(lane(gate, '    fixup_only: true\n'), ids));
  assert.equal(b.length, 1, b.join('\n'));
  assert.match(b[0]!, /the step itself is no gate declaring on_fail/);
});

test('record_proof: one file, no {repo} needed; both keys required', T, () => {
  const ok = loadLane(lane(gate + '    record_proof: { result: artifacts/r.json, command: write-r --out artifacts/r.json }\n', ''), ids);
  assert.deepEqual(defects(ok), []);
  assert.deepEqual(ok.lane!.steps[1]!.recordProof, { result: 'artifacts/r.json', command: 'write-r --out artifacts/r.json' });
  const missing = defects(loadLane(lane(gate + '    record_proof: { result: artifacts/r.json }\n', ''), ids));
  assert.deepEqual(missing.map((d) => d.split(':')[0]), ['WFC-113 steps[1](review).record_proof.command']);
  const escape = defects(loadLane(lane(gate + '    record_proof: { result: ../r.json, command: x }\n', ''), ids));
  assert.match(escape.join('\n'), /carries a \.\. segment/);
});
