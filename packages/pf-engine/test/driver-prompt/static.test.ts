// The workflow contract's static invariants over this lane's TS sources (polyforge#286 dev.29 D2b, R11
// static_ids_coincidences.json): ports of static_ids_test.go TestNoStepIDOrLaneNameLiterals (⑥) and static_c4_test.go
// TestExecutionPlaneNamesNoLaneVocabulary / TestLaneVocabularyScanBites (①), scoped to the sources this lane ported
// (packages/pf-engine/src/driver/prompt, packages/pf-core/src/harness). The Go table's keys are Go files; the ones
// this lane ported map onto their TS files, and the scan must find exactly the mapped coincidences — none, since
// neither spawn.go, contractblock.go, subagentrec.go, common/harness nor the taken leaves carry one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import ts from 'typescript';
import * as workflow from '@polyforge/pf-core/workflow';
import { goDriverTestdata, repoRoot, shippedBundleDirs } from './helpers.ts';

/** The TS sources this lane owns, by their scan key's directory. */
const scanned: [key: string, dir: string][] = [
  ['driver/prompt', join(repoRoot, 'packages', 'pf-engine', 'src', 'driver', 'prompt')],
  ['common/harness', join(repoRoot, 'packages', 'pf-core', 'src', 'harness')],
];

/** The Go files this lane ported (wholly or the taken leaves) → their TS file's scan key. */
const ported: Record<string, string> = {
  'driver/spawn.go': 'driver/prompt/spawn.ts',
  'driver/contractblock.go': 'driver/prompt/contractblock.ts',
  'driver/subagentrec.go': 'driver/prompt/subagentrec.ts',
  'common/harness/harness.go': 'common/harness/harness.ts',
  'common/harness/concise.go': 'common/harness/concise.ts',
  'common/harness/prohibited.go': 'common/harness/prohibited.ts',
};

interface Token {
  kind: 'ident' | 'string';
  text: string;
  line: number;
}

/** The identifiers and string literal values of one TS source (module specifiers excluded, as Go excludes imports). */
function tokens(src: string, name: string): Token[] {
  const sf = ts.createSourceFile(name, src, ts.ScriptTarget.ES2024, true, ts.ScriptKind.TS);
  const out: Token[] = [];
  const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const visit = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier) {
      for (const c of n.getChildren(sf)) if (c !== n.moduleSpecifier) visit(c);
      return;
    }
    if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) out.push({ kind: 'ident', text: n.text.replace(/^#/, ''), line: line(n) });
    else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      out.push({ kind: 'string', text: n.text, line: line(n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

async function sources(): Promise<{ key: string; src: string }[]> {
  const out: { key: string; src: string }[] = [];
  for (const [key, dir] of scanned) {
    const files = (await readdir(dir)).filter((f) => f.endsWith('.ts')).sort();
    assert.ok(files.length > 0, `${dir} holds no TS file: the scan reads nothing`);
    for (const f of files) out.push({ key: `${key}/${f}`, src: await readFile(join(dir, f), 'utf8') });
  }
  return out;
}

/** Go: shippedIDs — every shipped lane's name and step ids. */
async function shippedIDs(): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const d of await shippedBundleDirs()) {
    ids.add(basename(d));
    const { lane, errors } = workflow.load(d);
    assert.equal(errors.length, 0, `${d}: ${errors.map((e) => e.message).join('; ')}`);
    for (const s of lane!.steps) ids.add(s.id);
  }
  return ids;
}

interface Coincidences {
  invariant: string;
  ids: string;
  coincidences: Record<string, string>;
}

test('TestNoStepIDOrLaneNameLiterals', { timeout: 30_000 }, async () => {
  const table = JSON.parse(await readFile(join(goDriverTestdata, 'static_ids_coincidences.json'), 'utf8')) as Coincidences;
  assert.ok(Object.keys(table.coincidences).length > 0 && Object.keys(table.coincidences).every((k) => /^[a-z]+\/[a-z0-9_]+\.go:.+$/.test(k)));
  // the coincidences of the Go files this lane ported, at their TS files
  const allowed = new Set<string>();
  for (const k of Object.keys(table.coincidences)) {
    const [file, lit] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
    if (ported[file] !== undefined) allowed.add(`${ported[file]}:${lit}`);
  }
  const ids = await shippedIDs();
  assert.ok(ids.size > 5 && ids.has('develop') && ids.has('fix'), 'the shipped ids');
  // the scan's own probe: a planted step-id literal is a string token, a module specifier is not
  const probe = tokens("import { x } from 'fix';\nconst s = 'fix';\n", 'probe.ts').filter((tk) => tk.kind === 'string' && ids.has(tk.text));
  assert.deepEqual(probe.map((tk) => tk.line), [2]);
  const hits: string[] = [];
  const seen = new Set<string>();
  for (const { key, src } of await sources()) {
    for (const tk of tokens(src, key)) {
      if (tk.kind !== 'string' || !ids.has(tk.text)) continue;
      const k = `${key}:${tk.text}`;
      seen.add(k);
      if (!allowed.has(k)) hits.push(`${k} (line ${tk.line})`);
    }
  }
  assert.deepEqual(hits.sort(), [], 'a step id or lane name as a literal (workflow contract ⑥): declare it in the lane instead');
  // the list names only what is there
  for (const k of allowed) assert.ok(seen.has(k), `listed literal ${k} no longer occurs`);
});

/** Go: laneVocab — the integration lane's terms (①). */
const laneVocab = ['pool', 'effects', 'fix_tickets', 'integration_moves', 'hold_clears', 'attributions', 'landing', 'integration_batch'];

/** Go: identWords — an identifier's lower-case words (camelCase, acronyms and snake_case). */
function identWords(id: string): string[] {
  const out: string[] = [];
  const rs = [...id];
  let cur: string[] = [];
  const flush = () => {
    if (cur.length > 0) out.push(cur.join('').toLowerCase());
    cur = [];
  };
  const upper = (r: string) => r !== r.toLowerCase() && r === r.toUpperCase();
  const lower = (r: string) => r !== r.toUpperCase() && r === r.toLowerCase();
  rs.forEach((r, i) => {
    if (r === '_') return flush();
    if (upper(r) && cur.length > 0 && (lower(rs[i - 1]!) || (i + 1 < rs.length && lower(rs[i + 1]!)))) flush();
    cur.push(r);
  });
  flush();
  return out;
}

/** Go: laneVocabHits — the lane-vocabulary tokens of one source. */
function laneVocabHits(src: string, rel: string): string[] {
  const hits: string[] = [];
  for (const tk of tokens(src, rel)) {
    let term = '';
    if (tk.kind === 'ident') {
      const words = '_' + identWords(tk.text).join('_') + '_';
      for (const w of laneVocab) if (words.includes('_' + w + '_')) term = w;
    } else {
      for (const w of laneVocab) {
        const multi = w.includes('_') && tk.text.includes(w);
        const tag = new RegExp(`\\b\\w+:"${w}[,"]`).test(tk.text);
        if (tk.text === w || multi || tag) term = w;
      }
    }
    if (term !== '') hits.push(`${rel}:${tk.line}: ${tk.text} (${term})`);
  }
  return hits;
}

test('TestExecutionPlaneNamesNoLaneVocabulary', { timeout: 30_000 }, async () => {
  const hits: string[] = [];
  for (const { key, src } of await sources()) hits.push(...laneVocabHits(src, key));
  // Go's two coincidences (driver/supervision.go:pool, daemon/landing.go:landing) sit outside what this lane ported
  assert.deepEqual(hits, [], "the execution plane names the integration lane's vocabulary");
});

test('TestLaneVocabularyScanBites', { timeout: 5_000 }, () => {
  for (const [src, n] of [
    ['const x = out["fix_tickets"];\n', 1],
    ['function writePool() {}\n', 1],
    ['interface T { integrationBatch: unknown }\nconst f = go.field("integration_batch", go.any);\nconst tag = `json:"integration_batch,omitempty"`;\n', 3],
    ['let effects = 1;\n', 1],
    ["const s = 'landing';\n", 1],
    ["const s = 'a retained close without its SessionEnd landing';\n", 0],
    ['let spool = 1, effective = 2;\n', 0],
  ] as const) {
    assert.equal(laneVocabHits(src, 'probe.ts').length, n, src);
  }
});
