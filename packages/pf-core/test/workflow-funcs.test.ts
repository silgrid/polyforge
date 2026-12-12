// The workflow package's pure functions against Go (polyforge#286 dev.29
// B1): conformance/tables/workflow-func-vectors.json holds every input of
// conformance/go/lanedump's corpus and Go's answer. The TS functions are run
// on the same inputs and the whole document is re-encoded the way the Go
// test wrote it (json.Encoder, one-space indent): the bytes must be equal.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { api } from '../../contract/index.ts';
import { decode, encodeLine } from '../../contract/index.ts';
import { go, GoTyped, type GoType } from '../../contract/index.ts';
import {
  acceptanceCriteria, acceptanceItems, acceptanceSection, hasAcceptance, isAcceptanceHeading,
} from '../../execution/src/workflow/acceptance.ts';
import { analysisItemCount, analysisRedoRequestID, contentFactsOf, prepareAnalysisRedo, replaceAnalysisSection, sectionEndingLine } from '../../execution/src/workflow/analysis.ts';
import { analysisUnconfirmed, autoAnalysisMarker, confirmAnalysisSection, hasAnalysis } from '../../contract/index.ts';
import { normalizeCandidate } from '../../workitem/src/workflow/candidate.ts';
import { childrenBranchTarget, validBranchName } from '../src/workflow/childrenbranch.ts';
import { paramValueProblem } from '../src/workflow/load.ts';
import { renderStepVars, splitFrontmatter } from '../src/workflow/workflow.ts';
import { base, clean, dir, isAbs, join as goJoin } from '../src/gostd/filepath.ts';
import { goQuote, trimSpace } from '../src/gostd/text.ts';

const repo = resolve(import.meta.dirname, '..', '..', '..');
const vecPath = join(repo, 'conformance', 'tables', 'workflow-func-vectors.json');

const S = go.string;
const B = go.bool;
const strs = go.slice(S);
const CriterionT = go.struct('workflow.AcceptanceCriterion', () => [go.field('ID', S), go.field('Text', S), go.field('Carrier', S)]);
const DocT = go.struct('lanedump.docVec', () => [
  go.field('doc', S), go.field('items', strs), go.field('items_found', B), go.field('whole_items', strs),
  go.field('criteria', go.slice(CriterionT)), go.field('criteria_found', B), go.field('section', S), go.field('section_found', B),
  go.field('has_acceptance', B), go.field('has_analysis', B), go.field('unconfirmed', B), go.field('facts', go.any),
  go.field('replaced', S), go.field('replaced_found', B), go.field('item_count', go.int), go.field('confirmed', S),
  go.field('confirmed_changed', B), go.field('redo', S), go.field('redo_error', S), go.field('redo_again', S),
  go.field('redo_request_id', S), go.field('redo_request_id_found', B), go.field('ending_line', S), go.field('ending_line_found', B),
  go.field('front', S), go.field('body', S), go.field('front_ok', B),
]);
const BranchT = go.struct('lanedump.branchVec', () => [
  go.field('template', S), go.field('seq', go.int), go.field('project', S), go.field('target', S), go.field('valid', B),
  go.field('name', S), go.field('name_ok', B),
]);
const RenderT = go.struct('lanedump.renderVec', () => [go.field('raw', S), go.field('vars', go.map(S)), go.field('out', S), go.field('error', S)]);
const SimpleT = go.struct('lanedump.simpleVec', () => [go.field('in', S), go.field('out', S), go.field('error', S), go.field('bool', B)]);
const PathT = go.struct('lanedump.pathVec', () => [
  go.field('a', S), go.field('b', S), go.field('clean', S), go.field('join', S), go.field('dir', S), go.field('base', S), go.field('is_abs', B),
]);
const TextT = go.struct('lanedump.textVec', () => [go.field('in', S), go.field('quote', S), go.field('trim_space', S)]);
const VecT = go.struct('lanedump.funcVectors', () => [
  go.field('comment', S), go.field('docs', go.slice(DocT)), go.field('branches', go.slice(BranchT)), go.field('render', go.slice(RenderT)),
  go.field('candidates', go.slice(SimpleT)), go.field('param_values', go.slice(SimpleT)), go.field('headings', go.slice(SimpleT)),
  go.field('auto_analysis_marker', S), go.field('paths', go.slice(PathT)), go.field('texts', go.slice(TextT)),
]);

type Rec = Record<string, any>;

function errText(f: () => unknown): [unknown, string] {
  try {
    return [f(), ''];
  } catch (e) {
    return [undefined, (e as Error).message];
  }
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const enc = new TextEncoder();
const dec = new TextDecoder();

function docVec(doc: string): Rec {
  const items = acceptanceItems(doc, false);
  const whole = acceptanceItems(doc, true);
  const crit = acceptanceCriteria(doc);
  const sec = acceptanceSection(doc);
  const rep = replaceAnalysisSection(doc, '  new body\n### 2. x\n');
  const conf = confirmAnalysisSection(doc);
  const [redo, redoErr] = errText(() => prepareAnalysisRedo(doc, 'redo_0123456789abcdef', '2026-12-04 10:00'));
  let again = '';
  if (redoErr === '') {
    // Go: `again, _ := PrepareAnalysisRedo(redo, …)` — on an error it answers redo itself
    const [a, aErr] = errText(() => prepareAnalysisRedo(redo as string, 'redo_fedcba9876543210', '2026-12-05 11:00'));
    again = aErr === '' ? (a as string) : (redo as string);
  }
  const rid = analysisRedoRequestID(doc);
  const end = sectionEndingLine(doc);
  const fm = splitFrontmatter(enc.encode(doc));
  return {
    doc, items: items.ids, items_found: items.found, whole_items: whole.ids,
    criteria: crit.items?.map((c) => ({ ID: c.id, Text: c.text, Carrier: c.carrier })) ?? null, criteria_found: crit.found,
    section: sec.text, section_found: sec.found, has_acceptance: hasAcceptance(doc), has_analysis: hasAnalysis(doc),
    unconfirmed: analysisUnconfirmed(doc), facts: new GoTyped(api.ContentFacts, contentFactsOf(doc)),
    replaced: rep.doc, replaced_found: rep.found, item_count: analysisItemCount(doc), confirmed: conf.content,
    confirmed_changed: conf.changed, redo: redoErr === '' ? redo : doc, redo_error: redoErr, redo_again: again, // Go answers (content, err)
    redo_request_id: rid.id, redo_request_id_found: rid.found, ending_line: end.line, ending_line_found: end.found,
    front: b64(fm.front ?? new Uint8Array()), body: b64(fm.body ?? new Uint8Array()), front_ok: fm.ok,
  };
}

test('the pure functions re-encode workflow-func-vectors.json byte for byte', () => {
  const text = readFileSync(vecPath, 'utf8');
  const v = decode(VecT as GoType<Rec>, text);
  const got: Rec = {
    comment: v['comment'],
    docs: (v['docs'] as Rec[]).map((d) => docVec(d['doc'])),
    branches: (v['branches'] as Rec[]).map((b) => {
      const target = childrenBranchTarget(b['template'], BigInt(b['seq']), b['project']);
      return { template: b['template'], seq: b['seq'], project: b['project'], target, valid: validBranchName(target), name: b['template'], name_ok: validBranchName(b['template']) };
    }),
    render: (v['render'] as Rec[]).map((r) => {
      const vars = r['vars'] === null ? null : new Map(Object.entries(r['vars'] as Record<string, string>));
      const [out, err] = errText(() => renderStepVars(enc.encode(r['raw']), vars));
      return { raw: r['raw'], vars: r['vars'], out: out === undefined ? '' : dec.decode(out as Uint8Array), error: err };
    }),
    candidates: (v['candidates'] as Rec[]).map((c) => {
      const [out, err] = errText(() => normalizeCandidate(c['in']));
      return { in: c['in'], out: out ?? '', error: err, bool: false };
    }),
    param_values: (v['param_values'] as Rec[]).map((p) => ({ in: p['in'], out: paramValueProblem(p['in']), error: '', bool: false })),
    headings: (v['headings'] as Rec[]).map((h) => ({ in: h['in'], out: '', error: '', bool: isAcceptanceHeading(h['in']) })),
    auto_analysis_marker: autoAnalysisMarker('task_9'),
    paths: (v['paths'] as Rec[]).map((p) => ({ a: p['a'], b: p['b'], clean: clean(p['a']), join: goJoin(p['a'], p['b']), dir: dir(p['a']), base: base(p['a']), is_abs: isAbs(p['a']) })),
    texts: (v['texts'] as Rec[]).map((t) => ({ in: t['in'], quote: goQuote(t['in']), trim_space: trimSpace(t['in']) })),
  };
  assert.ok((got['docs'] as Rec[]).length > 100, 'the corpus lost its documents');
  const out = encodeLine(VecT as GoType<Rec>, got, { indent: ' ' });
  if (out !== text) {
    // name the first differing entry for a readable failure
    const want = decode(VecT as GoType<Rec>, text);
    for (const key of ['docs', 'branches', 'render', 'candidates', 'param_values', 'headings', 'paths', 'texts']) {
      const a = got[key] as Rec[];
      const b = want[key] as Rec[];
      for (let i = 0; i < b.length; i++) {
        const t = go.slice(go.any);
        const ga = encodeLine(t as GoType<unknown>, [a[i]]);
        const gb = encodeLine(t as GoType<unknown>, [b[i]]);
        if (ga !== gb) assert.fail(`${key}[${i}] differs:\n  ts: ${ga}\n  go: ${gb}`);
      }
    }
    assert.equal(out, text);
  }
});
