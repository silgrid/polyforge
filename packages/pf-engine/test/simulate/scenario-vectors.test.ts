// scenario-vectors.test.ts — the scenario reader against the Go one (polyforge#286 dev.29 C7, moved with the
// reader into @polyforge/pf-engine/simulate by D2e): every vector of conformance/tables/c7-scenario-vectors.json
// (written by conformance/go/c7xval from internal/polyforge/simulate's Load and Validate) — the error text, or the
// decoded scenario and every problem Validate finds against the table's lane. Since dev.30 COMPAT a YAML syntax error is
// npm yaml's: an error carrying one is compared up to its "yaml: " (the typed-decode texts stay Go's).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from '@polyforge/pf-core/workflow';
import { load as loadScenario, validate as validateScenario, type Scenario } from '../../src/simulate/index.ts';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const table = JSON.parse(readFileSync(join(repo, 'conformance', 'tables', 'c7-scenario-vectors.json'), 'utf8')) as {
  lane: Record<string, string>;
  cases: { yaml: string; error: string; scenario: unknown; problems: string[] | null }[];
};
const dir = mkdtempSync(join(tmpdir(), 'd2e-scen-'));
const syntax = (m: string): string => m.replace(/yaml: (?!unmarshal errors)[\s\S]*$/, 'yaml: <syntax error>');
test.after(() => rmSync(dir, { recursive: true, force: true }));

function summarize(sc: Scenario): unknown {
  const obj = <V, W>(m: ReadonlyMap<string, V> | null, f: (v: V) => W): Record<string, W> => Object.fromEntries([...(m ?? [])].map(([k, v]) => [k, f(v)]));
  return {
    name: sc.name, description: sc.description, goal: sc.workItem.goal, body: sc.workItem.body,
    attrs: sc.workItem.attrs && sc.workItem.attrs.size > 0 ? [...sc.workItem.attrs.keys()].sort() : null,
    project: obj(sc.project.steps, (ps) => ({ skip: ps.skip, by: ps.by, params: ps.params && obj(ps.params, (v) => v) })),
    script: sc.script && obj(sc.script, (list) => list && list.map((o) => ({ kind: o.kind, text: o.text, answer: o.answer, has_answer: o.hasAnswer }))),
    expect: sc.expect && {
      steps: sc.expect.steps, final: sc.expect.final,
      asks: sc.expect.asks === null ? null : Number(sc.expect.asks), rewinds: sc.expect.rewinds === null ? null : Number(sc.expect.rewinds),
    },
  };
}

test('scenario vectors: Load and Validate answer what the Go simulate package answers', { timeout: 60_000 }, () => {
  const laneDir = join(dir, 'workflows', 'lane');
  mkdirSync(join(dir, 'workflows', '_shared'), { recursive: true });
  for (const [rel, text] of Object.entries(table.lane)) {
    mkdirSync(dirname(join(laneDir, rel)), { recursive: true });
    writeFileSync(join(laneDir, rel), text);
  }
  const { lane, errors } = load(laneDir);
  assert.deepEqual(errors, []);
  assert.ok(table.cases.length >= 300);
  let retired = 0;
  table.cases.forEach((c, i) => {
    const cdir = join(dir, 'c' + i);
    mkdirSync(cdir);
    const path = join(cdir, 's.yaml');
    writeFileSync(path, c.yaml);
    const what = `case ${i}: ${JSON.stringify(c.yaml)}`;
    if (/\bowner:/.test(c.yaml) && c.error === '') {
      // the owner's word on a spent budget went with the ask it answered: the key is refused now
      assert.throws(() => loadScenario(path), /owner is no key of a fail outcome/, what);
      retired++;
      return;
    }
    let sc: Scenario;
    try {
      sc = loadScenario(path);
    } catch (e) {
      assert.equal(syntax((e as Error).message.replaceAll(cdir, '<dir>')), syntax(c.error), what);
      return;
    }
    assert.equal('', c.error, what);
    assert.deepEqual(summarize(sc), withoutOwner(c.scenario), what);
    assert.deepEqual(validateScenario(sc, lane!), c.problems, what);
  });
  assert.ok(retired > 0);
});

/** Go's decoded scenario without the retired owner member of each scripted outcome. */
function withoutOwner(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutOwner);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'owner').map(([k, x]) => [k, withoutOwner(x)]));
  return v;
}
