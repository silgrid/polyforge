// The contract adapters against conformance/tables/contract-adapt-vectors.json (the Go loader reads the same table):
// a lane of an earlier contract loads as its current-contract twin does and records how it was adapted; a contract
// outside the window is refused; every version of the window has an adapter and a vector.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { marshal } from '../src/contract/gojson.ts';
import { ContractAdapters } from '../src/workflow/contract-adapt.ts';
import { CodeContractRetired, CodeContractVersion, ContractVersion, MinContractVersion } from '../src/workflow/contract.ts';
import { foreignSnapshot, load, type LoadResult } from '../src/workflow/load.ts';
import { goLane, LaneT } from './workflow/dump.ts';

const T = { timeout: 60_000 };
const repo = resolve(import.meta.dirname, '..', '..', '..');

interface Vectors {
  shared: Record<string, string>;
  adapt: { name: string; from: number; lane: string; want: string; notes: string[] }[];
  refuse: { name: string; lane: string; code: string }[];
}
const vec: Vectors = JSON.parse(readFileSync(join(repo, 'conformance', 'tables', 'contract-adapt-vectors.json'), 'utf8'));

function loadYAML(yaml: string): LoadResult {
  const root = mkdtempSync(join(tmpdir(), 'pf-core-adapt-'));
  try {
    for (const [rel, text] of Object.entries(vec.shared)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    mkdirSync(join(root, 'lane'));
    writeFileSync(join(root, 'lane', 'workflow.yaml'), yaml);
    return load(join(root, 'lane'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The loaded lane as Go encodes it, its directories, declared contract and adapted record left out. */
function laneShape(r: LoadResult): string {
  assert.ok(r.lane !== null);
  const l = goLane(r.lane) as Record<string, unknown>;
  return marshal(LaneT, { ...l, Dir: '', Shared: '', Contract: 0, Adapted: null } as never);
}

const defects = (r: LoadResult) => r.errors.map((e) => `${e.code} ${e.path}: ${e.message}`);

test('an earlier-contract lane loads as its current twin and records how it was adapted', T, () => {
  for (const v of vec.adapt) {
    const got = loadYAML(v.lane);
    const want = loadYAML(v.want);
    assert.equal(laneShape(got), laneShape(want), v.name);
    assert.deepEqual(defects(got), defects(want), v.name);
    assert.deepEqual(got.lane!.adapted, { from: v.from, notes: v.notes }, v.name);
    assert.equal(Number(got.lane!.contract), v.from, v.name);
    assert.equal(want.lane!.adapted, null, v.name);
    if (got.errors.length === 0) assert.equal(foreignSnapshot(got), null, `${v.name}: a snapshot of it runs`);
  }
});

test('a contract outside the window is refused, and a snapshot of it is foreign', T, () => {
  for (const v of vec.refuse) {
    const got = loadYAML(v.lane);
    assert.deepEqual(got.errors.map((e) => e.code), [v.code], v.name);
    assert.equal(foreignSnapshot(got)?.code, v.code, v.name);
  }
  assert.ok(vec.refuse.some((v) => v.code === CodeContractRetired) && vec.refuse.some((v) => v.code === CodeContractVersion));
});

test('every version of the window has its adapter and a vector', T, () => {
  assert.equal(MinContractVersion, ContractVersion - 1, 'the window keeps the current version and the one before it');
  for (let v = MinContractVersion; v < ContractVersion; v++) {
    assert.ok(ContractAdapters.some((a) => a.from === v && a.to === v + 1), `no adapter from contract ${v}`);
    assert.ok(vec.adapt.some((x) => x.from === v), `no adapt vector from contract ${v}`);
  }
  for (const a of ContractAdapters) assert.ok(a.from >= MinContractVersion, `the adapter from ${a.from} is outside the window: delete it`);
});
