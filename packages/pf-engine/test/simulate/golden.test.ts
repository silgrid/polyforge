// G1 / trajectory (polyforge#286 dev.29 D2e; plan-test R3 ①, TS-SPLIT §4 D2e): the generated scenarios of the five
// shipped lanes run through the TS driver give the timelines Go recorded under conformance/golden/workflows/simulate
// (`pf --json workflows simulate workflows/<lane> --auto`, 42 scenarios) — every scenario entry byte for byte once
// the document is encoded as Go encodes it (the repository root written <repo>). The CLI's own byte-for-byte run of
// the same goldens is pf-cli test/verbs-workflows/simulate.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeLine, go } from '@polyforge/pf-core/contract';
import { ContractVersion, load } from '@polyforge/pf-core/workflow';
import { auto, ResultT, run, type Result } from '../../src/simulate/index.ts';

const repo = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');
const lanes = ['develop', 'epic', 'integrate', 'micro', 'release'];
/** what the byte-for-byte comparisons covered */
const matched = { lanes: 0, scenarios: 0, events: 0 };

interface Doc {
  ok: boolean;
  contract: number;
  lane: string;
  dir: string;
  source: string;
  scenarios: Result[];
}
const DocT = go.struct<Doc>('cli.simulateDoc', () => [
  go.field('ok', go.bool), go.field('contract', go.int), go.field('lane', go.string), go.field('dir', go.string),
  go.field('source', go.string), go.field('scenarios', go.slice(ResultT)),
]);

function golden(lane: string): { exit: number; stdout: string; stderr: string } {
  return JSON.parse(readFileSync(join(repo, 'conformance', 'golden', 'workflows', 'simulate', lane + '.json'), 'utf8'));
}

function loadLane(name: string) {
  const { lane, errors } = load(join(repo, 'workflows', name));
  assert.deepEqual(errors, []);
  assert.ok(lane);
  return lane;
}

test('red slice: the develop lane\'s first generated scenario (all green) gives Go\'s timeline', { timeout: 60_000 }, async () => {
  const lane = loadLane('develop');
  const sc = auto(lane)[0]!;
  const res = await run(AbortSignal.timeout(50_000), lane, sc);
  const want = (JSON.parse(golden('develop').stdout) as Doc).scenarios[0];
  assert.deepEqual(JSON.parse(encodeLine(ResultT, res)), want);
});

for (const name of lanes) {
  test(`G1: workflows/${name} --auto — the document byte for byte`, { timeout: 300_000 }, async () => {
    const lane = loadLane(name);
    const scenarios: Result[] = [];
    for (const sc of auto(lane)) scenarios.push(await run(AbortSignal.timeout(60_000), lane, sc));
    const doc: Doc = { ok: scenarios.every((r) => r.ok), contract: ContractVersion, lane: lane.name, dir: join(repo, 'workflows', name), source: '', scenarios };
    const g = golden(name);
    assert.equal(g.exit, doc.ok ? 0 : 1);
    const got = encodeLine(DocT, doc, { indent: '  ' }).replaceAll(repo, '<repo>');
    if (got !== g.stdout) {
      const want = JSON.parse(g.stdout) as Doc;
      const have = JSON.parse(got) as Doc;
      for (let i = 0; i < Math.max(want.scenarios.length, have.scenarios.length); i++) assert.deepEqual(have.scenarios[i], want.scenarios[i], `scenario ${i}`);
      assert.equal(got, g.stdout);
    }
    matched.lanes++;
    matched.scenarios += scenarios.length;
    for (const r of scenarios) matched.events += r.timeline.length;
  });
}

test('G1 covers the 5 lanes, 42 scenarios and 1007 events the goldens hold', { timeout: 10_000 }, () => {
  assert.deepEqual(matched, { lanes: 5, scenarios: 42, events: 1007 });
});
