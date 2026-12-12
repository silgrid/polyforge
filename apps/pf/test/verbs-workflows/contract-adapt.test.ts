// contract-adapt.test.ts — a lane of the previous workflow contract in `pf workflows`: check warns WFL-101 once per
// adapter note (the lane still passes), show carries `adapted: {from, notes}` (absent for a current lane), and
// `pf --json version` reports the contract range the build loads.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeLine } from '../../../../packages/contract/index.ts';
import { ContractAdapters, ContractVersion, MinContractVersion, load } from '@polyforge/pf-core/workflow';
import { versionJSON } from '../../src/kernel/version.ts';
import { workflowsCheck } from '../../src/verbs/workflows/check.ts';
import { ShowDocT, workflowsShow } from '../../src/verbs/workflows/show.ts';
import type { JudgedLane } from '../../src/verbs/workflows/common.ts';

const T = { timeout: 30_000 };

function writeLane(contract: number, extra: string): { root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), 'pf-cli-adapt-'));
  const dir = join(root, 'demo');
  mkdirSync(join(dir, 'steps'), { recursive: true });
  writeFileSync(join(dir, 'workflow.yaml'), `contract: ${contract}\nname: demo\ndescription: d\n${extra}steps:\n  - id: plan\n    budget: {wall_minutes: 10}\n`);
  writeFileSync(join(dir, 'steps', 'plan.md'), '---\nname: plan\ndescription: d\n---\n\nRun plan.\n');
  mkdirSync(join(root, '_shared'), { recursive: true });
  return { root, dir };
}

function judged(dir: string): JudgedLane {
  const { lane, errors } = load(dir);
  return { name: 'demo', dir, source: '', lane, errors, shadowed: false };
}

const notes = ContractAdapters.find((a) => a.from === MinContractVersion)!.notes;

test('check: a previous-contract lane passes with one WFL-101 warning per adapter note', T, () => {
  const { root, dir } = writeLane(MinContractVersion, 'owner_asks: true\n');
  try {
    const rep = workflowsCheck({ lane: judged(dir), scenarios: '', workspace: '', projects: [], hostConfigPath: join(root, 'none.toml') });
    const w = rep.lanes[0]!.errors.filter((f) => f.code === 'WFL-101');
    assert.equal(w.length, notes.length);
    assert.ok(w.every((f) => f.severity === 'warning' && f.path === 'contract' && f.line === 1));
    assert.ok(w[0]!.message.includes(`contract ${MinContractVersion} read through its adapter`) && w[0]!.message.endsWith(notes[0]!), w[0]!.message);
    assert.equal(rep.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const cur = writeLane(ContractVersion, '');
  try {
    const rep = workflowsCheck({ lane: judged(cur.dir), scenarios: '', workspace: '', projects: [], hostConfigPath: join(cur.root, 'none.toml') });
    assert.deepEqual(rep.lanes[0]!.errors.filter((f) => f.code === 'WFL-101'), []);
  } finally {
    rmSync(cur.root, { recursive: true, force: true });
  }
});

test('show: adapted {from, notes} for a previous-contract lane, absent for a current one', T, async () => {
  for (const [v, want] of [[MinContractVersion, { from: MinContractVersion, notes: [...notes] }], [ContractVersion, undefined]] as const) {
    const { root, dir } = writeLane(v, '');
    try {
      const roots = { builtinRoot: async () => root, loadLaneDir: async (abs: string) => judged(abs) };
      const doc = JSON.parse(encodeLine(ShowDocT, await workflowsShow({ lane: dir, workspace: null, projects: [], cwd: root, roots, hostConfigPath: join(root, 'none.toml') })));
      assert.deepEqual(doc.adapted, want);
      assert.equal(doc.ok, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('version: the contract range this build loads', T, () => {
  assert.deepEqual(JSON.parse(versionJSON()).contract, { min: MinContractVersion, max: ContractVersion });
});
