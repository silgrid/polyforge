// carries: packages/workspace/src/config/wsyaml.ts, conformance/tables/b2-config-xval-vectors.json
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathBytes } from '@polyforge/kernel';
import { q, table, tsAnswer } from '../../../conformance/config-fixture.mts';
import { WorkspaceError, loadWorkspaceYAMLBytes, projectKeys, type WorkspaceConfig } from '../src/config/wsyaml.ts';

const T = { timeout: 120_000 };
const qs = (l: readonly string[] | null) => (l === null ? null : l.map(q));
// ---------------------------------------------------------------------------
// `.polyforge.yaml`: the TS loader vs workspace.LoadBytes over one corpus.

function dumpWS(c: WorkspaceConfig | null): unknown {
  if (c === null) return null;
  const lists = (m: Map<string, Map<string, string[]>> | null) =>
    m === null ? null : Object.fromEntries([...m].map(([p, ks]) => [q(p), Object.fromEntries([...ks].map(([k, l]) => [q(k), qs(l)]))]));
  const leaves = <T>(m: Map<string, Map<string, T>> | null, f: (v: T) => unknown) =>
    m === null ? null : Object.fromEntries([...m].map(([p, ks]) => [q(p), Object.fromEntries([...ks].map(([k, v]) => [q(k), f(v)]))]));
  return {
    models: lists(c.models), skip: leaves(c.skip, (v) => v), by: leaves(c.by, (v) => q(v)),
    params: leaves(c.params, (vals) => Object.fromEntries([...vals].map(([n, v]) => [q(n), q(v)]))),
    tiers: lists(c.tiers), project_keys: qs(projectKeys(c)),
  };
}

/** Go workspace.MigrateHint as the legacy refusal appends it (legacy.go:29, :107); TS drops it. */
const MigrateHintSuffix = ' — run `pf config migrate` (it moves the values into cli.toml and deletes the section)';

test('`.polyforge.yaml`: the TS loader reads one corpus as Go\'s workspace loader did', T, () => {
  const { path, cases } = table.wsyaml;
  let failures = 0;
  let cut = 0;
  cases.forEach(({ text, go }, i) => {
    const b = pathBytes(text);
    const ts = tsAnswer(() => ({ ok: true, config: dumpWS(loadWorkspaceYAMLBytes(b, path)) }));
    if (ts.ok === false) {
      ts.types = [];
      try {
        loadWorkspaceYAMLBytes(b, path);
      } catch (err) {
        if (err instanceof WorkspaceError) {
          ts.path = q(err.path);
          ts.reason = q(err.reason);
        }
      }
    }
    const goReason = String(go.reason ?? '');
    if (goReason.endsWith(MigrateHintSuffix + '"')) {
      // The same refusal — each retired
      // section's key and line — without Go's pointer to the deleted verb
      cut++;
      const cutHint = (v: unknown) => String(v).replace(MigrateHintSuffix + '"', '"');
      assert.deepEqual(ts, { ...go, error: cutHint(go.error), reason: cutHint(goReason) });
      return;
    }
    try {
      // a YAML syntax error is npm yaml's since dev.30 COMPAT: compared up to its "yaml: "
      const cut = (a: Record<string, unknown>) => JSON.parse(JSON.stringify(a).replace(/yaml: (?!unmarshal errors)(?:[^"\\]|\\.)*?(\\")"/g, 'yaml: <syntax error>$1"'));
      assert.deepEqual(cut(ts), cut(go));
    } catch {
      failures++;
      if (failures <= 8) console.log(`yaml case ${i} ${JSON.stringify(text)}\n  go: ${JSON.stringify(go)}\n  ts: ${JSON.stringify(ts)}`);
    }
  });
  console.log(`yaml corpus: ${cases.length} cases, ${failures} differ, ${cut} are the cut-D6 legacy-section refusals`);
  assert.equal(failures, 0);
});
