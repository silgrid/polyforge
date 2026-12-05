// fuzz-lanes.ts — differential fuzz of the TS lane loader against the Go
// one (polyforge#286 dev.29 B1). Builds N mutated lanes — the built-in
// lanes and the synthetic cases of load-cases.json, each with one to four
// random edits to its workflow.yaml, a definition or a skill — dumps them
// through conformance/go/lanedump (TestLaneDumpFuzz) and through
// test/workflow/dump.ts, and reports every case whose dumps differ.
//
//   node packages/pf-core/scripts/fuzz-lanes.ts [count=500] [seed=1]
//
// Exit 0 when every dump matches, 1 otherwise (mismatches written under
// /tmp/B1-fuzz-<seed>/). Needs Go (GOWORK=off) and the repository tree.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { synthRows, type FileSpec, type SynthCase } from '../test/workflow/dump.ts';

const repo = resolve(import.meta.dirname, '..', '..', '..');
const count = Number(process.argv[2] ?? 500);
const seed = Number(process.argv[3] ?? 1);
const work = `/tmp/B1-fuzz-${seed}`;

let state = seed >>> 0 || 1;
function rnd(n: number): number {
  // xorshift32
  state ^= state << 13;
  state >>>= 0;
  state ^= state >>> 17;
  state ^= state << 5;
  state >>>= 0;
  return state % n;
}
const pick = <T>(xs: readonly T[]): T => xs[rnd(xs.length)]!;

const VALUES = ['true', 'false', 'yes', '1', '-1', '0', '181', '"x"', "'y'", '[a]', '[]', '{a: 1}', '{}', '~', '', '*a', '&a x', '!!str 3',
  '!!int "2"', '0x10', '1e3', '1.5', '" "', 'work', 'check', 'Bad', 'merge', 'bar', 'heavy', 'none', 'pi:m', '[pi:m, nocolon]', '"{repo}"',
  '"a/{repo}"', '"/x/{repo}"', 'fragments/x.md', '../x', '|\n  block\n', '>-\n  folded\n', '9223372036854775808', '"line\\nbreak"', 'get', '[get, get]',
  'read-only', 'workspace', 'any', 'open', 'off', '[push, destructive]', '["cmd:  git push *"]', '["cmd:"]', '[push, push]', '{files: read-only}', '{network: open, deny: [install]}'];
const KEYS = ['contract', 'name', 'description', 'max_rewinds', 'uncounted_rewinds', 'acceptance', 'children_branch', 'epic', 'resume_reset',
  'landing_lock', 'exclusive', 'defaults', 'steps', 'id', 'gate', 'on_fail', 'waivable', 'skippable', 'rewind_only', 'human_mergeable',
  'protected_stop', 'budget', 'model_candidates', 'model_tier', 'params', 'vars', 'vars_files', 'skill', 'resources', 'hub', 'wrap_attrs',
  'fast_check_proof', 'facts_proof', 'target', 'wall_minutes', 'tool_minutes', 'admission', 'locks', 'verbs', 'attrs', 'result', 'command',
  'reason_contains', 'max', 'enter', 'exit', 'tiers', 'inputs', 'harness', 'output', 'commands', '<<', 'unknown_key', 'access', 'files', 'network',
  'deny', 'autonomy', 'confirm', 'enforce'];
const CHARS = [':', '-', ' ', '\t', '"', "'", '\n', '[', ']', '{', '}', ',', '&', '*', '!', '|', '>', '#', '?', '%', '@', '`', '\r', 'é', '\u0085'];

/** One random edit of a text. */
function mutate(text: string): string {
  const lines = text.split('\n');
  const i = rnd(Math.max(lines.length, 1));
  switch (rnd(9)) {
    case 0:
      lines.splice(i, 1);
      break;
    case 1:
      lines.splice(i, 0, lines[i] ?? '');
      break;
    case 2: {
      const j = rnd(lines.length);
      [lines[i], lines[j]] = [lines[j]!, lines[i]!];
      break;
    }
    case 3: {
      const ind = (lines[i] ?? '').match(/^ */)![0];
      lines.splice(i, 0, `${ind}${pick(KEYS)}: ${pick(VALUES)}`);
      break;
    }
    case 4: {
      const m = (lines[i] ?? '').match(/^(\s*-?\s*[\w<]+:)(.*)$/);
      if (m) lines[i] = `${m[1]} ${pick(VALUES)}`;
      else lines[i] = (lines[i] ?? '') + pick(VALUES);
      break;
    }
    case 5:
      lines[i] = rnd(2) ? '  ' + (lines[i] ?? '') : (lines[i] ?? '').replace(/^ {1,2}/, '');
      break;
    case 6: {
      const l = lines[i] ?? '';
      const k = rnd(l.length + 1);
      lines[i] = l.slice(0, k) + l.slice(k + 1);
      break;
    }
    case 7: {
      const l = lines[i] ?? '';
      const k = rnd(l.length + 1);
      lines[i] = l.slice(0, k) + pick(CHARS) + l.slice(k);
      break;
    }
    default: {
      const m = (lines[i] ?? '').match(/^(\s*-?\s*)([\w<]+)(:.*)$/);
      if (m) lines[i] = m[1] + pick(KEYS) + m[3];
      break;
    }
  }
  return lines.join('\n');
}

/** The .md and .yaml files of a repository directory (scripts/ left out), relative to it. */
function textFiles(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(dir, rel))) {
    const r = rel === '' ? name : `${rel}/${name}`;
    const st = statSync(join(dir, r));
    if (st.isDirectory()) {
      if (name !== 'scripts') out.push(...textFiles(dir, r));
    } else if ((name.endsWith('.md') || name.endsWith('.yaml')) && name !== 'README.md') out.push(r);
  }
  return out;
}

const builtin = readdirSync(join(repo, 'workflows')).filter((n) => !n.startsWith('_'));
const wfFiles = textFiles(join(repo, 'workflows'));
const synth = (JSON.parse(readFileSync(join(repo, 'conformance', 'golden', 'workflows', 'load-cases.json'), 'utf8')) as { cases: SynthCase[] }).cases;

const cases: SynthCase[] = [];
for (let n = 0; n < count; n++) {
  if (rnd(2) === 0) {
    // a built-in lane over the built-in tree, edited in place
    const laneName = pick(builtin);
    const files: Record<string, FileSpec> = {};
    const candidates = wfFiles.filter((f) => f.startsWith(laneName + '/') || f.startsWith('_shared/'));
    const edits = 1 + rnd(4);
    for (let e = 0; e < edits; e++) {
      const target = rnd(2) === 0 ? `${laneName}/workflow.yaml` : pick(candidates);
      const prev = files[`workflows/${target}`]?.text ?? readFileSync(join(repo, 'workflows', target), 'utf8');
      files[`workflows/${target}`] = rnd(20) === 0 ? { delete: true } : { text: mutate(prev) };
    }
    const user = rnd(4) === 0;
    cases.push({ name: `fuzz/${n}/${laneName}`, base: 'workflows', files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k.replace(/^workflows\//, ''), v])),
      ops: [user ? { kind: 'user', dir: laneName, shared: './_shared' } : { kind: 'load', dir: laneName }] });
  } else {
    const c = pick(synth);
    const files: Record<string, FileSpec> = { ...c.files };
    const texts = Object.keys(files).filter((k) => files[k]!.text !== undefined);
    if (texts.length === 0) continue;
    const edits = 1 + rnd(3);
    for (let e = 0; e < edits; e++) {
      const k = rnd(2) === 0 && files['lane/workflow.yaml']?.text !== undefined ? 'lane/workflow.yaml' : pick(texts);
      files[k] = { text: mutate(files[k]!.text!) };
    }
    cases.push({ name: `fuzz/${n}/${c.name}`, files, ops: c.ops });
  }
}

rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const inPath = join(work, 'cases.json');
const goOut = join(work, 'go.txt');
writeFileSync(inPath, JSON.stringify({ comment: `fuzz seed ${seed}`, cases }));
execFileSync('go', ['test', '-count=1', '-run', '^TestLaneDumpFuzz$', './conformance/go/lanedump'], {
  cwd: repo, env: { ...process.env, GOWORK: 'off', PF_LANE_DUMP_IN: inPath, PF_LANE_DUMP_OUT: goOut }, stdio: ['ignore', 'ignore', 'inherit'],
});
const want = new Map<string, string>();
for (const line of readFileSync(goOut, 'utf8').split('\n')) {
  if (line === '') continue;
  const tab = line.indexOf('\t');
  want.set(line.slice(0, tab), line.slice(tab + 1));
}
const tmp = join(work, 'ts');
const rows = synthRows(cases, tmp);
let bad = 0;
for (const [name, got] of rows) {
  if (want.get(name) !== got) {
    bad++;
    if (bad <= 50) writeFileSync(join(work, `mismatch-${bad}.txt`), `${name}\ngo: ${want.get(name)}\nts: ${got}\n`);
  }
}
rmSync(tmp, { recursive: true, force: true });
console.log(`fuzz seed=${seed}: ${rows.length} dumps, ${rows.length - bad} equal, ${bad} differ${bad ? ` (see ${relative(process.cwd(), work)}/mismatch-*.txt)` : ''}`);
process.exitCode = bad === 0 ? 0 : 1;
