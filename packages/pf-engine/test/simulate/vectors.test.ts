// vectors.test.ts — the TS driver's whole runs against Go's (polyforge#286 dev.29 D2e; the trajectory parity of
// plan-test G3): every vector of conformance/tables/d2e-simulate-vectors.json (written by conformance/go/d2exval:
// Go simulate — driver.New + Run over the stub step agent — on the five shipped lanes and four written lanes; asks
// answered and not, blocked hand-offs, gate FAILs, spent budgets carried out by each owner word, uncounted rewinds,
// skips, persons, params, dispatch bounds, expects that do not hold) is run through @polyforge/pf-engine/simulate
// and its result, encoded as Go encodes it, must equal Go's: every value and the key order (the scenario's directory
// written <dir>, every RFC 3339 stamp <stamp>; the table's JSON is compared after one JSON.parse on both sides, so
// the string escapes themselves are G1's — golden.test.ts — not this test's).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { marshal } from '@polyforge/pf-core/contract';
import { load as loadLane, SharedDir, type Lane } from '@polyforge/pf-core/workflow';
import { writeLane } from '../driver-state/helpers.ts';
import * as simulate from '../../src/simulate/index.ts';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const table = JSON.parse(readFileSync(join(repo, 'conformance', 'tables', 'd2e-simulate-vectors.json'), 'utf8')) as {
  lanes: Record<string, string>;
  cases: { lane: string; yaml: string; auto: number; max_dispatches?: number; result: unknown }[];
};
const dir = mkdtempSync(join(tmpdir(), 'd2e-vec-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const stampRe = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g;

/** The shipped lanes' max_rewinds when the vectors were recorded, where the lane now declares another. */
const recordedMaxRewinds: Record<string, number> = { develop: 3, epic: 3, micro: 3 };

/** The shipped lane's directory, or a copy of it carrying the rewind budget the vectors were recorded with. */
function shippedAsRecorded(name: string): string {
  const src = join(repo, 'workflows', name);
  const max = recordedMaxRewinds[name];
  if (max === undefined) return src;
  const root = join(dir, 'shipped', 'workflows');
  if (!existsSync(join(root, SharedDir))) cpSync(join(repo, 'workflows', SharedDir), join(root, SharedDir), { recursive: true });
  const dst = join(root, name);
  cpSync(src, dst, { recursive: true });
  const yaml = join(dst, 'workflow.yaml');
  writeFileSync(yaml, readFileSync(yaml, 'utf8').replace(/^max_rewinds: \d+$/m, `max_rewinds: ${max}`));
  return dst;
}

function lanes(): Map<string, Lane> {
  const root = join(dir, 'workflows');
  mkdirSync(join(root, SharedDir), { recursive: true });
  const out = new Map<string, Lane>();
  for (const [name, front] of Object.entries(table.lanes)) {
    const { lane, errors } = loadLane(front === '' ? shippedAsRecorded(name) : writeLane(root, name, front));
    assert.deepEqual(errors, [], name);
    out.set(name, lane!);
  }
  return out;
}

type Case = (typeof table.cases)[number];
/** A scenario scripting the owner's word on a spent budget: the key went with the ask it answered. */
const ownerWord = (c: Case): boolean => /\bowner:/.test(c.yaml);
/** A run whose Go result asked the owner on a spent rewind budget. */
const spentBudget = (c: Case): boolean => JSON.stringify(c.result).includes('budget is spent');
const retired = table.cases.filter((c) => ownerWord(c) || spentBudget(c)).length;

const byLane = new Map<string, typeof table.cases>();
for (const c of table.cases) byLane.set(c.lane, [...(byLane.get(c.lane) ?? []), c]);

test('the vector table covers the five shipped lanes and the written ones', { timeout: 10_000 }, () => {
  assert.deepEqual([...byLane.keys()].sort(), ['develop', 'epic', 'gated', 'integrate', 'micro', 'notes', 'notesw', 'release', 'zero']);
  assert.ok(table.cases.length >= 290, String(table.cases.length));
  assert.equal(retired, 77, 'the vectors a spent budget now parks instead of asking');
});

let all: Map<string, Lane> | null = null;
for (const [name, cases] of byLane) {
  test(`Go simulate vectors: ${name} (${cases.length})`, { timeout: 300_000 }, async () => {
    all ??= lanes();
    const lane = all.get(name)!;
    const scDir = join(dir, 'sc-' + name);
    mkdirSync(scDir, { recursive: true });
    const scPath = join(scDir, 's.yaml');
    for (const c of cases) {
      const what = `${name} ${JSON.stringify(c.yaml)} (auto ${c.auto}, max ${c.max_dispatches ?? 0})`;
      let sc: simulate.Scenario;
      if (c.auto > 0) sc = simulate.auto(lane)[c.auto - 1]!;
      else {
        writeFileSync(scPath, c.yaml);
        if (ownerWord(c)) {
          assert.throws(() => simulate.load(scPath), /owner is no key of a fail outcome/, what);
          continue;
        }
        sc = simulate.load(scPath);
      }
      const res = await simulate.run(new AbortController().signal, lane, sc, { maxDispatches: c.max_dispatches ?? 0 });
      if (spentBudget(c)) {
        // Go asked the owner on a FAIL past the budget; that FAIL now parks the work item instead
        assert.equal(res.final, 'blocked', what);
        assert.equal(res.asks, 0, what);
        continue;
      }
      const got = marshal(simulate.ResultT, res).replaceAll(scDir, '<dir>').replace(stampRe, '<stamp>');
      assert.deepEqual(JSON.parse(got), c.result, what);
      assert.equal(JSON.stringify(JSON.parse(got)), JSON.stringify(c.result), `${what}: key order`);
    }
  });
}
