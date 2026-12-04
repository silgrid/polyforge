// Acceptance of the Go-style encoder on what Go actually printed: every
// recorded --json document under conformance/golden/ — the cli-unit runs'
// stdout and stderr envelope (R2), the CLI's request bodies to the fake
// daemon and hub (R2), and the workflows show/simulate/validate goldens
// (R3/G2) — parsed and re-encoded must come out byte-identical.
//
// Two levels:
//   untyped — parseOrdered → marshal(go.any) (key order as recorded): checks
//     escaping, numbers, null/[]/{} and MarshalIndent layout on real output;
//   typed — every object node of ≥ 2 keys whose key set fits a schema type
//     (all keys are its fields, all its required fields present) is decoded
//     into that type and re-encoded from the type: field order from
//     go-layout.json, omitempty/zero values, nested types. A node counts as
//     verified when one fitting type reproduces it exactly.
//
// The recordings were normalized after the fact (internal/polyforge/cli/
// record_test.go): "<now>", "<repo>", "<tmp>"… were spliced into Go's bytes
// unescaped, so a re-encode that escapes HTML writes those placeholders back
// literally. The escaping mode of each document is read off its own bytes
// (< present → escaped; a literal < > & outside placeholders → not).
//
// Set PF_CORE_GOLDEN_REPORT=<file> to get the counts as JSON.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OrderedObject, api, cli, compact, decode, go, marshal, marshalIndent, parseOrdered, protocol, type GoField, type GoType } from '../src/contract/index.ts';
import { repoRoot } from '../scripts/gen-contract.ts';

const golden = join(repoRoot, 'conformance', 'golden');
const PH = '(PATH|repo|tmp|n|port|usage|size|sha256|now|volatile)';
const PH_LITERAL = new RegExp(`<${PH}>`, 'g');
const PH_AT = new RegExp(`^<${PH}>`);

/** out equals recorded, a literal placeholder in recorded matching its escaped spelling in out. */
function sameModuloPlaceholders(recorded: string, out: string): number {
  let i = 0;
  let j = 0;
  while (i < recorded.length && j < out.length) {
    if (recorded[i] === out[j]) {
      i++;
      j++;
      continue;
    }
    const m = recorded[i] === '<' ? PH_AT.exec(recorded.slice(i, i + 12)) : null;
    const esc = m ? `\\u003c${m[1]}\\u003e` : '';
    if (m && out.startsWith(esc, j)) {
      i += m[0].length;
      j += esc.length;
      continue;
    }
    return i;
  }
  return i === recorded.length && j === out.length ? -1 : i;
}

interface Doc {
  id: string;
  kind: 'stdout' | 'envelope' | 'notice' | 'request';
  origin: 'cli' | 'fake-passthrough' | 'workflows';
  text: string;
}

function collect(): Doc[] {
  const docs: Doc[] = [];
  const dir = join(golden, 'cli-unit');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.jsonl')).sort()) {
    const evs = readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    for (const ev of evs) {
      if (ev.kind !== 'run') {
        const body = (ev.body as string).trim();
        if (body.startsWith('{') || body.startsWith('[')) docs.push({ id: `cli-unit/${f}#${ev.seq}`, kind: 'request', origin: 'cli', text: ev.body });
        continue;
      }
      if (!ev.argv.includes('--json') && !ev.argv.includes('-json')) continue;
      const id = `cli-unit/${f}#run${ev.run}(${ev.test})`;
      if (ev.stdout) {
        const text = ev.stdout.endsWith('\n') ? ev.stdout.slice(0, -1) : ev.stdout;
        const responses = evs.filter((e: any) => e.kind !== 'run' && e.run === ev.run && e.test === ev.test).map((e: any) => (e.response as string).replace(/\n$/, ''));
        docs.push({ id, kind: 'stdout', origin: responses.includes(text) ? 'fake-passthrough' : 'cli', text });
      }
      const last = (ev.stderr as string).trimEnd().split('\n').pop() ?? '';
      // the last stderr line under --json: the refusal envelope (api.Error),
      // or file create's analysis notice (verbs_aihub.go:520-531)
      if (last.startsWith('{')) docs.push({ id, kind: /^\{"code":/.test(last) ? 'envelope' : 'notice', origin: 'cli', text: last });
    }
  }
  for (const sub of ['show', 'simulate', 'validate']) {
    for (const f of readdirSync(join(golden, 'workflows', sub)).sort()) {
      const g = JSON.parse(readFileSync(join(golden, 'workflows', sub, f), 'utf8'));
      docs.push({ id: `workflows/${sub}/${f}`, kind: 'stdout', origin: 'workflows', text: g.stdout.replace(/\n$/, '') });
    }
  }
  return docs;
}

function modeOf(text: string): { indent: string | null; escapeHTML: boolean; conflict: boolean } {
  const m = /^[[{]\n([ \t]+)/.exec(text);
  const bare = text.replace(PH_LITERAL, '');
  const escaped = /\\u00(3c|3e|26)/.test(bare);
  const literal = /[<>&]/.test(bare);
  return { indent: m ? m[1]! : null, escapeHTML: escaped || !literal, conflict: escaped && literal };
}

interface StructInfo {
  name: string;
  type: GoType;
  names: Set<string>;
  required: string[];
}

function structTypes(): StructInfo[] {
  const out: StructInfo[] = [];
  for (const [mod, ns] of [['api', api], ['cli', cli], ['protocol', protocol]] as const) {
    for (const [name, v] of Object.entries(ns)) {
      const t = v as GoType;
      if (typeof t !== 'object' || t === null || t.kind !== 'struct') continue;
      const fields = t.fields!() as readonly GoField[];
      out.push({ name: `${mod}.${name}`, type: t, names: new Set(fields.map((f) => f.name)), required: fields.filter((f) => !f.omitempty && !f.omitzero).map((f) => f.name) });
    }
  }
  return out;
}

test('every recorded --json document re-encodes byte-identically (untyped), and its schema-typed nodes re-encode from their types (typed)', (t) => {
  const docs = collect();
  const types = structTypes();
  assert.equal(types.length, 129, 'the 129 schema types');

  const untypedFail: { id: string; origin: string; kind: string; why: string }[] = [];
  const notGo: { id: string; why: string }[] = [];
  const counts: Record<string, { docs: number; identical: number }> = {};
  const typedByType: Record<string, number> = {};
  const fitButMismatch: { id: string; keys: string; candidates: string[] }[] = [];
  let nodes = 0;
  let verified = 0;
  let rootsVerified = 0;
  const envelopeRoots: string[] = [];

  for (const d of docs) {
    const key = `${d.kind}/${d.origin}`;
    counts[key] ??= { docs: 0, identical: 0 };
    counts[key].docs++;
    const mode = modeOf(d.text);
    let value: unknown;
    try {
      value = parseOrdered(d.text);
    } catch (e) {
      untypedFail.push({ id: d.id, origin: d.origin, kind: d.kind, why: `not JSON: ${(e as Error).message}` });
      continue;
    }
    if (mode.conflict) {
      untypedFail.push({ id: d.id, origin: d.origin, kind: d.kind, why: 'both escaped and literal HTML characters' });
      continue;
    }
    const opts = { escapeHTML: mode.escapeHTML };
    const out = mode.indent !== null ? marshalIndent(go.any, value, '', mode.indent, opts) : marshal(go.any, value, opts);
    const at = sameModuloPlaceholders(d.text, out);
    if (at < 0) counts[key].identical++;
    else if (d.origin === 'fake-passthrough' && mode.indent === null && compact(d.text, false) !== d.text) {
      notGo.push({ id: d.id, why: 'a fake body with whitespace outside strings, passed through verbatim (not encoding/json output)' });
    } else {
      untypedFail.push({ id: d.id, origin: d.origin, kind: d.kind, why: `differs at byte ${at}: recorded ${JSON.stringify(d.text.slice(at, at + 40))} vs ${JSON.stringify(out.slice(at, at + 40))}` });
    }

    // typed: walk the object nodes
    const visit = (node: unknown, isRoot: boolean): void => {
      if (Array.isArray(node)) {
        node.forEach((x) => visit(x, false));
        return;
      }
      if (!(node instanceof OrderedObject)) return;
      const keys = node.keys();
      if (keys.length >= 2 || (isRoot && d.kind === 'envelope')) {
        const fits = types.filter((ty) => keys.every((k) => ty.names.has(k)) && ty.required.every((r) => keys.includes(r)));
        if (fits.length > 0) {
          nodes++;
          const text = marshal(go.any, node);
          const hit = fits.find((ty) => {
            try {
              return marshal(ty.type, decode(ty.type, text)) === text;
            } catch {
              return false;
            }
          });
          if (hit) {
            verified++;
            typedByType[hit.name] = (typedByType[hit.name] ?? 0) + 1;
            if (isRoot) rootsVerified++;
            if (isRoot && d.kind === 'envelope') envelopeRoots.push(hit.name);
          } else {
            fitButMismatch.push({ id: d.id, keys: keys.join(','), candidates: fits.map((f) => f.name) });
          }
        }
      }
      for (const [, x] of node.entries) visit(x, false);
    };
    visit(value, true);
  }

  const report = { documents: docs.length, counts, untypedFail, notGo, typed: { nodesFittingASchemaType: nodes, verified, rootsVerified, byType: typedByType, fitButMismatch } };
  if (process.env.PF_CORE_GOLDEN_REPORT) writeFileSync(process.env.PF_CORE_GOLDEN_REPORT, JSON.stringify(report, null, 2) + '\n');
  for (const [k, c] of Object.entries(counts).sort()) t.diagnostic(`untyped ${k}: ${c.identical}/${c.docs} identical`);
  t.diagnostic(`typed: ${verified}/${nodes} schema-fitting object nodes verified (${rootsVerified} whole documents) across ${Object.keys(typedByType).length} types`);
  for (const f of untypedFail) t.diagnostic(`untyped miss ${f.id} [${f.kind}/${f.origin}]: ${f.why}`);
  for (const f of notGo) t.diagnostic(`not Go output ${f.id}: ${f.why}`);
  for (const f of fitButMismatch) t.diagnostic(`typed miss ${f.id}: {${f.keys}} fits ${f.candidates.join('|')} but none reproduces it`);

  // the bar: every document Go printed re-encodes exactly
  assert.ok(docs.length >= 600, `only ${docs.length} documents found`);
  assert.deepEqual(untypedFail, [], 'every recorded document re-encodes byte-identically');
  // every --json envelope is an api.Error, re-encoded from the type
  const envelopes = docs.filter((d) => d.kind === 'envelope').length;
  assert.equal(envelopes, 15);
  assert.deepEqual(envelopeRoots, new Array(envelopes).fill('api.Error'));
  // the analysis notice, through a hand-written descriptor of its Go struct
  const notices = docs.filter((d) => d.kind === 'notice');
  assert.equal(notices.length, 2);
  for (const d of notices) assert.equal(marshal(analysisNotice, decode(analysisNotice, d.text)), d.text, d.id);
  // typed coverage may only grow (raise the floor with the recordings)
  assert.ok(verified >= TYPED_FLOOR, `typed nodes verified ${verified} < floor ${TYPED_FLOOR}`);
  const unexplained = fitButMismatch.filter((f) => !TYPED_MISS_EXPLAINED.has(`${f.id} {${f.keys}}`));
  assert.deepEqual(unexplained, [], 'a node fitting a schema type must re-encode from it, or be listed with its reason');
  assert.ok(notGo.length <= NOT_GO_CEILING, `${notGo.length} documents are not Go output (ceiling ${NOT_GO_CEILING})`);
});

// verbs_aihub.go:520-526's anonymous struct
const analysisNotice = go.struct('cli.analysisNote', () => [
  go.field('analysis', go.struct('cli.analysisNote.Analysis', () => [
    go.field('state', go.string),
    go.field('task_id', go.string, 'omitempty'),
    go.field('detail', go.string, 'omitempty'),
  ])),
]);

// The floor of typed verification on today's recordings (raise it with them).
const TYPED_FLOOR = 159;
// At most this many passthrough fake bodies may be non-Go (11 today: the
// hand-written raw literals of internal/polyforge/cli/verbs_test.go:20
// cannedWI and resume_accept_lost_work_test.go:16 style, verbs_test.go:997).
const NOT_GO_CEILING = 11;
// Nodes whose key set fits a schema type that did not write them, each with
// the reason.
const TYPED_MISS_EXPLAINED = new Map<string, string>([
  ['cli-unit/TestOpsEndSessionJSON.jsonl#run1(TestOpsEndSessionJSON) {status,work_item_id}',
    'the end-session answer, not a cli.StatusJob (StatusJob writes work_item_id first)'],
  ['cli-unit/TestOpsModelsTableAndJSON.jsonl#run2(TestOpsModelsTableAndJSON) {window,cells,warnings}',
    'the fake daemon\'s hand-written /models body: its warning carries "step":"" which modelhealth.Warning (step omitempty) never writes'],
  ['cli-unit/TestOpsModelsTableAndJSON.jsonl#run2(TestOpsModelsTableAndJSON) {model,step,rule,model_deaths}',
    'the same hand-written warning ("step":"" under omitempty)'],
  ['cli-unit/TestStepHubAndAskPostTheirCalls.jsonl#11 {name,value}',
    'hub.wrap-attrs args (value is an object), not a protocol.OverrideParam (value string)'],
  ['cli-unit/TestW78ConfigWorkflowsParams.jsonl#run1(TestW78ConfigWorkflowsParams) {id,params}',
    'a config-workflows step (params: per-project map), not a protocol.ParamsStepView (params: list)'],
]);
