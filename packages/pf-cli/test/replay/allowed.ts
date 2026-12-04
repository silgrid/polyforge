// allowed.ts — the replay's reading of conformance/allowed-diffs.json, the one list of the TS pf's
// registered differences from the Go pf (polyforge#286 dev.29 CDEDUP item 5; it replaces C4's
// verbs-config/allowed.ts, C6's verbs-watch/allowed.ts and the A1 regexes each lane gate carried).
//
//   allowedGolden(into)  a copy of the cli-unit recording with every rewrite (Go text → TS text on a run's
//                        stdout/stderr) and dropFiles (recorded paths the TS pf no longer leaves) applied:
//                        a run whose only differences are registered then replays as a plain pass;
//   acceptedBy(...)      the entry whose accept patterns cover every problem of a run the recording cannot
//                        express (an unrecorded request, a reordered flag listing);
//   rewriteText(s)       one recorded text with the rewrites applied;
//   xvalText(s)          the Go-side text rewrites of the config cross-check (xval entries).

import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GOLDEN_DIR, REPO_ROOT } from './suite.ts';

/** A text rewrite: a literal from, or a JS regex re (flags, default "g"), and its replacement. */
export interface Rewrite {
  from?: string;
  re?: string;
  flags?: string;
  to: string;
}

/** Runs (test name → run numbers) and the problem patterns that must cover every problem of such a run. */
export interface Accept {
  runs: Record<string, number[]>;
  problems: string[];
}

/** One registered difference. */
export interface AllowedDiff {
  id: string;
  lane: string;
  source: string;
  go: string;
  ts: string;
  why: string;
  affects: string[];
  rewrite?: Rewrite[];
  dropFiles?: string;
  accept?: Accept[];
  xval?: Rewrite[];
}

/** The list's path. */
export const ALLOWED_DIFFS_PATH = join(REPO_ROOT, 'conformance', 'allowed-diffs.json');

/** The entries, in file order. */
export const ALLOWED_DIFFS: readonly AllowedDiff[] = (JSON.parse(readFileSync(ALLOWED_DIFFS_PATH, 'utf8')) as { diffs: AllowedDiff[] }).diffs;

/** Applies rewrites to s; counts each applied rewrite under its entry id. */
function applyRewrites(s: string, pick: (d: AllowedDiff) => Rewrite[] | undefined, hits?: Map<string, number>): string {
  for (const d of ALLOWED_DIFFS) {
    for (const w of pick(d) ?? []) {
      const next = w.re !== undefined ? s.replace(new RegExp(w.re, w.flags ?? 'g'), w.to) : s.split(w.from!).join(w.to);
      if (next !== s) hits?.set(d.id, (hits.get(d.id) ?? 0) + 1);
      s = next;
    }
  }
  return s;
}

type Rec = Record<string, unknown> & { kind?: string };

/** A copy of the recording (golden, default the cli-unit one) under into/golden with every rewrite and dropFiles applied. */
export function allowedGolden(into: string, golden: string = GOLDEN_DIR): { dir: string; hits: Map<string, number> } {
  const dir = join(into, 'golden');
  mkdirSync(dir, { recursive: true });
  const hits = new Map<string, number>();
  const drops = ALLOWED_DIFFS.filter((d) => d.dropFiles !== undefined).map((d) => ({ id: d.id, re: new RegExp(d.dropFiles!) }));
  for (const name of readdirSync(golden)) {
    const src = join(golden, name);
    if (!name.endsWith('.jsonl')) {
      cpSync(src, join(dir, name));
      continue;
    }
    const lines = readFileSync(src, 'utf8').split('\n').map((line) => {
      if (line.trim() === '') return line;
      const r = JSON.parse(line) as Rec;
      if (r.kind !== 'run') return line;
      let changed = false;
      for (const field of ['files', 'tree_after'] as const) {
        const m = r[field] as Record<string, unknown> | undefined;
        if (!m) continue;
        for (const p of Object.keys(m)) {
          const d = drops.find((x) => x.re.test(p));
          if (!d) continue;
          delete m[p];
          hits.set(d.id, (hits.get(d.id) ?? 0) + 1);
          changed = true;
        }
      }
      for (const field of ['stdout', 'stderr'] as const) {
        const s = r[field];
        if (typeof s !== 'string') continue;
        const next = applyRewrites(s, (d) => d.rewrite, hits);
        if (next !== s) {
          r[field] = next;
          changed = true;
        }
      }
      return changed ? JSON.stringify(r) : line;
    });
    writeFileSync(join(dir, name), lines.join('\n'));
  }
  return { dir, hits };
}

/** The entry accepting a replayed run whose every problem one of its patterns covers (null = none). */
export function acceptedBy(test: string, run: number, problems: readonly string[]): AllowedDiff | null {
  if (problems.length === 0) return null;
  for (const d of ALLOWED_DIFFS) {
    for (const a of d.accept ?? []) {
      if (!a.runs[test]?.includes(run)) continue;
      const res = a.problems.map((p) => new RegExp(p));
      if (problems.every((p) => res.some((re) => re.test(p)))) return d;
    }
  }
  return null;
}

/** A recorded Go text with every rewrite applied (what the TS pf prints instead). */
export function rewriteText(s: string): string {
  return applyRewrites(s, (d) => d.rewrite);
}

/** The config cross-check's Go-side text with the xval rewrites applied. */
export function xvalText(s: string): string {
  return applyRewrites(s, (d) => d.xval);
}
