// The byte-preserving `.polyforge.yaml` step editor (src/config/yamledit.ts)
// against Go's: the cases of internal/polyforge/cli/config_yaml_edit_test.go
// ported one for one, then every vector of
// conformance/tables/b2-yamledit-vectors.json (written by Go's own editor,
// see internal/polyforge/cli/b2_yamledit_vectors_test.go) replayed byte for
// byte. Strings in the file carry invalid UTF-8 bytes as lone surrogates
// U+DC80–U+DCFF, the form text.ts's decodeGoString gives a Go string. Since
// dev.30 COMPAT a YAML syntax error is npm yaml's: a refusal carrying one is
// compared up to its "yaml: " (the typed-decode texts stay Go's).

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from '../../contract/scripts/gen-contract.ts';
import {
  StepLeafModels, StepLeafParams, editStepsYAML, isWorkspaceKey, leafName, parseModelList, parseStepKey, quotedList,
  stepLeafValue, stepValue, type StepKey,
} from '../src/config/yamledit.ts';

type Json = any;
const V: Json = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'b2-yamledit-vectors.json'), 'utf8'));

const q = (s: unknown): string => JSON.stringify(s);
/** A refusal with a YAML syntax error's text cut (npm yaml words them; a typed decode's "unmarshal errors" stays). */
const syntax = (m: string | null): string | null => m?.replace(/yaml: (?!unmarshal errors)[\s\S]*$/, 'yaml: <syntax error>') ?? null;

function key(project: string, step: string, leaf = '', param = ''): StepKey {
  return { project, step, leaf, param };
}

/**
 * Runs fn over every vector; fn returns null on a match or a description of
 * the difference. A vector known(v) names (a deviation owned outside this
 * module, see KNOWN below) must still differ — once it matches, its entry
 * is stale and fails the run.
 */
function check<T>(t: TestContext, name: string, list: T[] | undefined, fn: (v: T) => string | null, known: (v: T) => boolean = () => false): void {
  assert.ok(Array.isArray(list) && list.length > 0, `${name}: no vectors in the file`);
  const failures: string[] = [];
  let deviations = 0;
  for (const v of list) {
    let msg: string | null;
    try {
      msg = fn(v);
    } catch (e) {
      msg = `${q(v)}: threw ${(e as Error).stack}`;
    }
    if (known(v)) {
      deviations++;
      if (msg === null) failures.push(`${q(v)}: a known deviation now matches Go — drop it from KNOWN`);
      continue;
    }
    if (msg !== null) failures.push(msg);
  }
  t.diagnostic(`${name}: ${list.length - deviations - failures.length}/${list.length - deviations} vectors pass, ${deviations} known deviations`);
  assert.deepEqual(failures.slice(0, 10), [], `${name}: ${failures.length} of ${list.length} vectors differ from Go`);
}

/**
 * KNOWN: the deviations from Go this module inherits; each lives in a
 * building block it imports, not here.
 * - tagBytes: src/yaml reads a node's strings with goString,
 *   which maps invalid UTF-8 to U+FFFD; a tag whose %-escapes spell invalid
 *   UTF-8 (`!%C0%AF`, `!<%ED%A0%80>`) is re-marshalled by expandFlow as
 *   `%EF%BF%BD…` where Go writes the original bytes back.
 * - paramBytes: workflow/load.ts paramValueProblem measures the value with
 *   TextEncoder, so an invalid byte (a lone surrogate) counts 3 bytes where
 *   Go's len counts 1: a value within Go's 256-byte bound that holds
 *   invalid bytes may be refused here as over it.
 * - refusedTag: src/yaml (dev.30 COMPAT) refuses the verbatim `!<!>` and a
 *   flow tag running into `,` (see refusedTag below), so expandFlow leaves
 *   such a flow entry as it is where Go expanded it.
 */
const KNOWN = {
  // the vectors whose Go output re-marshals such a tag (an expanded flow entry)
  tagBytes: (out: string): boolean => /\n {8}t: !(%C0%AF|<%ED%A0%80>) x\n/.test(out),
  // dev.30 COMPAT refuses what yaml.v3 read and npm yaml would read otherwise: the verbatim `!<!>` (yaml.v3: `!`)
  // and a flow tag running into `,` (yaml.v3: tag characters, another structure); a flow entry holding one, which
  // Go expanded, is left unexpanded
  refusedTag: (text: string, out: string): boolean => {
    const m = /!<!>|![\w!]*,\S/.exec(text);
    return m !== null && !out.includes(text.slice(text.lastIndexOf('\n', m.index) + 1, text.indexOf('\n', m.index)));
  },
  paramBytes: (v: Json): boolean => v.leaf === StepLeafParams && v.raw === '\udcff'.repeat(86),
};

/** The thrown message, or null when fn returns. */
function refusal(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

// ---------------------------------------------------------------------------
// config_yaml_edit_test.go

function diffLineCount(a: string, b: string): number {
  const al = a.split('\n');
  const bl = b.split('\n');
  let n = 0;
  for (let i = 0; i < al.length || i < bl.length; i++) {
    if ((al[i] ?? '') !== (bl[i] ?? '')) n++;
  }
  return n;
}

// denseStepsYAML is a comment-dense workspace yaml the step editor must
// keep byte-identical outside the addressed line.
const denseStepsYAML = `# header comment
summarize:
  models: ["pi:s"]
  # summarize comment
steps:
  alpha:
    # grill comment
    grill:
      models: ["pi:before"]
      # grill trailing comment
    # code comment
    code:
      models: ["pi:code"]
    default: { models: ["pi:d"] }
memory_policy:
  default: { record: [a] }
`;

test('TestStepsChainWritePreservesBytes: a chain edit changes exactly its line; an inserted entry rewrites none', () => {
  const after = editStepsYAML(denseStepsYAML, key('alpha', 'grill'), '["claude:x", "pi:y"]', true);
  assert.ok(diffLineCount(denseStepsYAML, after) === 1 && after.includes('      models: ["claude:x", "pi:y"]'),
    `want exactly the grill models line changed:\n${after}`);
  const added = editStepsYAML(denseStepsYAML, key('beta', 'fix'), '["pi:f"]', true);
  assert.ok(added.startsWith(denseStepsYAML.slice(0, denseStepsYAML.indexOf('memory_policy:'))),
    `a new project must be appended inside the steps block without rewriting it:\n${added}`);
  assert.ok(added.includes('  beta:\n    fix:\n      models: ["pi:f"]\nmemory_policy:'), `new entry not created in block style inside steps:\n${added}`);
  const fresh = editStepsYAML('', key('alpha', 'grill'), '["pi:a"]', true);
  assert.equal(fresh, 'steps:\n  alpha:\n    grill:\n      models: ["pi:a"]\n', 'an empty file must gain a block-style entry');
});

test('TestStepsFlowEntryExpandsOnce: a flow-style step entry expands into block style keeping every value', () => {
  const after = editStepsYAML(denseStepsYAML, key('alpha', 'default'), '["pi:new"]', true);
  assert.ok(after.includes('    default:\n      models: ["pi:new"]\nmemory_policy:'), `flow default entry not expanded and set:\n${after}`);
  const kept = editStepsYAML('steps:\n  alpha: { grill: { models: [pi:a] }, code: { models: [pi:c] } }\n', key('alpha', 'grill'), '["pi:b"]', true);
  assert.equal(kept, 'steps:\n  alpha:\n    grill:\n      models: ["pi:b"]\n    code:\n      models: [\'pi:c\']\n',
    'flow expansion must keep the other entries');
});

test('TestStepsChainUnsetDeletesEntry: a cleared entry disappears, and an emptied project/section with it', () => {
  const after = editStepsYAML(denseStepsYAML, key('alpha', 'code'), '', false);
  assert.ok(!after.includes('    code:') && after.includes('    # code comment\n    default:'), `a chain-only entry must be deleted:\n${after}`);
  const only = 'steps:\n  alpha:\n    fix: { models: [pi:a] }\nsummarize: { models: [] }\n';
  assert.equal(editStepsYAML(only, key('alpha', 'fix'), '', false), 'summarize: { models: [] }\n', 'an emptied project and steps section must go');
  assert.equal(editStepsYAML(denseStepsYAML, key('zeta', 'fix'), '', false), denseStepsYAML, 'unsetting an absent key must be a byte-identical no-op');
});

// ---------------------------------------------------------------------------
// Go's vectors

test('vectors: editStepsYAML', (t) => {
  const texts: string[] = V.texts;
  assert.ok(Array.isArray(texts) && texts.length > 0, 'no texts in the vector file');
  check(t, 'edits', V.edits, (v: Json) => {
    const got = editStepsYAML(texts[v.text]!, key(v.project, v.step, v.leaf, v.param), v.value, v.set);
    if (got === v.out) return null;
    return `text ${v.text} ${q(texts[v.text])} ${v.set ? 'set' : 'unset'} ${q([v.project, v.step, v.leaf, v.param])} ${q(v.value)}:\n  got ${q(got)}\n  Go  ${q(v.out)}`;
  }, (v: Json) => KNOWN.tagBytes(v.out) || KNOWN.refusedTag(texts[v.text]!, v.out));
});

test('vectors: stepLeafValue', (t) => {
  check(t, 'leaf_values', V.leaf_values, (v: Json) => {
    let got: string | undefined;
    const err = refusal(() => { got = stepLeafValue(v.key, v.leaf, v.raw); });
    const want = v.err ?? null;
    if (syntax(err) !== syntax(want)) return `${q(v.key)} ${q(v.raw)}: refusal ${q(err)}, Go ${q(want)}`;
    if (err === null && got !== v.value) return `${q(v.key)} ${q(v.raw)}: got ${q(got)}, Go ${q(v.value)}`;
    if (err === null && (v.leaf === '' || v.leaf === StepLeafModels) && stepValue(v.raw) !== v.value) {
      return `${q(v.raw)}: stepValue ${q(stepValue(v.raw))}, Go ${q(v.value)}`;
    }
    return null;
  }, KNOWN.paramBytes);
});

test('vectors: parseModelList (and quotedList over its items)', (t) => {
  check(t, 'model_lists', V.model_lists, (v: Json) => {
    let got: string[] | undefined;
    const err = refusal(() => { got = parseModelList(v.raw); });
    const want = v.err ?? null;
    if (syntax(err) !== syntax(want)) return `${q(v.raw)}: refusal ${q(err)}, Go ${q(want)}`;
    if (err !== null) return null;
    if (q(got) !== q(v.items)) return `${q(v.raw)}: items ${q(got)}, Go ${q(v.items)}`;
    const quoted = stepValue(v.raw);
    return quoted === quotedList(v.items ?? []) ? null : `${q(v.raw)}: stepValue ${q(quoted)} is not quotedList of the items`;
  });
});

test('vectors: parseStepKey, leafName, isWorkspaceKey', (t) => {
  check(t, 'step_keys', V.step_keys, (v: Json) => {
    const k = parseStepKey(v.key);
    const got = k === null ? { ok: false, project: '', step: '', leaf: '', param: '' } : { ok: true, ...k };
    const want = { ok: v.ok, project: v.project, step: v.step, leaf: v.leaf, param: v.param };
    if (q(got) !== q(want)) return `${q(v.key)}: parsed ${q(got)}, Go ${q(want)}`;
    const ln = leafName(k ?? key('', ''));
    if (ln !== v.leaf_name) return `${q(v.key)}: leafName ${q(ln)}, Go ${q(v.leaf_name)}`;
    const ws = isWorkspaceKey(v.key);
    return ws === v.workspace ? null : `${q(v.key)}: isWorkspaceKey ${ws}, Go ${v.workspace}`;
  });
});

test('the params leaf names its param; the zero leaf is models', () => {
  assert.equal(leafName(key('p', 's')), StepLeafModels);
  assert.equal(leafName(key('p', 's', StepLeafParams, 'x')), StepLeafParams);
});
