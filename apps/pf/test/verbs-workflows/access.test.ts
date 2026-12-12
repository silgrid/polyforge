// access.test.ts — the lane key `access` in `pf workflows` (polyforge#286 dev.31 AUTH-STEP-KEY):
//   - check lists a step's access value looser than the built-in default (harness/access relaxations: today network
//     open) among the high-risk keys, at the layer that declares it (the step's own map, else defaults.access);
//   - show carries each step's composed access and defaults.access, omitted when absent, so a lane without access
//     prints exactly as before.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeLine } from '../../../../packages/contract/index.ts';
import { ContractVersion, load } from '@polyforge/pf-core/workflow';
import { workflowsCheck } from '../../src/verbs/workflows/check.ts';
import { ShowDocT, workflowsShow } from '../../src/verbs/workflows/show.ts';
import type { JudgedLane } from '../../src/verbs/workflows/common.ts';

const T = { timeout: 30_000 };

/** A lane `demo` under a fresh root: its workflow.yaml (header, then front) and a definition per step id. */
function writeLane(front: string, ids: string[]): { root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), 'pf-cli-access-'));
  const dir = join(root, 'demo');
  mkdirSync(join(dir, 'steps'), { recursive: true });
  writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: demo\ndescription: d\n${front}`);
  for (const id of ids) writeFileSync(join(dir, 'steps', id + '.md'), `---\nname: ${id}\ndescription: d\n---\n\nRun ${id}.\n`);
  mkdirSync(join(root, '_shared'), { recursive: true });
  return { root, dir };
}

function judged(dir: string): JudgedLane {
  const { lane, errors } = load(dir);
  return { name: 'demo', dir, source: '', lane, errors, shadowed: false };
}

const accessLane =
  'defaults:\n  access: {network: open}\nsteps:\n' +
  '  - id: plan\n    budget: {wall_minutes: 10}\n' +
  '  - id: build\n    budget: {wall_minutes: 10}\n    access: {network: open, deny: [push]}\n' +
  '  - id: review\n    budget: {wall_minutes: 10}\n    access: {network: off, files: read-only}\n';

test('check: a looser access value is a high-risk key, at the layer that declares it', T, () => {
  const { root, dir } = writeLane(accessLane, ['plan', 'build', 'review']);
  try {
    const rep = workflowsCheck({ lane: judged(dir), scenarios: '', workspace: '', projects: [], hostConfigPath: join(root, 'none.toml') });
    const keys = rep.lanes[0]!.review.filter(r => r.kind === 'key' && r.key.startsWith('access.'))
      .map(r => ({ key: r.key, step: r.step, path: r.path, line: r.line, value: r.value }));
    assert.deepEqual(keys, [
      { key: 'access.network', step: 'plan', path: 'defaults.access.network', line: 5, value: 'open' },
      { key: 'access.network', step: 'build', path: 'steps[1](build).access.network', line: 11, value: 'open' },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('show: each step\'s composed access and defaults.access; a lane without access prints no access field', T, async () => {
  const { root, dir } = writeLane(accessLane, ['plan', 'build', 'review']);
  try {
    const roots = { builtinRoot: async () => root, loadLaneDir: async (abs: string) => judged(abs) };
    const doc = await workflowsShow({ lane: dir, workspace: null, projects: [], cwd: root, roots, hostConfigPath: join(root, 'none.toml') });
    const json = JSON.parse(encodeLine(ShowDocT, doc));
    assert.deepEqual(json.defaults.access, { network: 'open' });
    assert.deepEqual(json.steps.map((s: { id: string; access?: unknown }) => [s.id, s.access]), [
      ['plan', { network: 'open' }],
      ['build', { network: 'open', deny: ['push'] }],
      ['review', { files: 'read-only', network: 'off' }],
    ]);

    writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: demo\ndescription: d\nsteps:\n  - id: plan\n`);
    const plain = encodeLine(ShowDocT, await workflowsShow({ lane: dir, workspace: null, projects: [], cwd: root, roots, hostConfigPath: join(root, 'none.toml') }));
    assert.ok(!plain.includes('"access"'), plain);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
