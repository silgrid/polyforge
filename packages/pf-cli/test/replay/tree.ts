// tree.ts — a recorded run's directory trees (polyforge#286 dev.29 CREC; record_test.go recPre). The recording
// carries, per run, the trees the Go test had built before the run — its t.TempDirs (<tmp>/<NNN>/...), the
// /tmp dirs it registered (/tmp/<prefix>-<n>/...) and testenv's process home (/tmp/pf-test-home-<n>/...) — as
// the whole tree on a test's first run and a delta (tree + tree_gone) on each later one. The replay folds the
// deltas up in run order and, before each run it executes, syncs the disk to that tree exactly: what an earlier
// run left that the recording does not have goes, what it has is written back. Sockets are left to the engines.
// The recording also carries what each run itself changed (tree_after): after a run, checkWrites reads the same
// trees back and reports every entry that differs from the recorded tree after the run — the run's own writes.
// A file's own placeholder spelling (an AGENTS.md naming `.repo/<repo>/`) is recorded escaped as <lt>repo>
// (record_test.go recLiteral): the placeholders are filled first, then <lt> turns back into <.

import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { compareStream } from './compare.ts';
import type { RunRec, TreeEntry } from './golden.ts';
import { fill, norm, type Layout } from './normalize.ts';

const PROC_HOME = '/tmp/pf-test-home-<n>';
const RAND_ROOT = /^\/tmp\/[A-Za-z][A-Za-z_-]*-<n>(?=\/|$)/;

/** A tree text with its placeholders filled and its own placeholder spellings unescaped. */
export function fillTreeText(s: string, L: Layout): string {
  return fill(s, L).replaceAll('<lt>', '<');
}

/** Folds one run's recorded delta into the tree (normalized path → entry). */
export function applyTreeDelta(tree: Map<string, TreeEntry>, run: Pick<RunRec, 'tree' | 'tree_gone'>): void {
  for (const p of run.tree_gone ?? []) tree.delete(p);
  for (const [p, e] of Object.entries(run.tree ?? {})) tree.set(p, e);
}

/** Folds what one run itself changed (tree_after) into the tree. */
export function applyAfterDelta(tree: Map<string, TreeEntry>, run: Pick<RunRec, 'tree_after' | 'tree_after_gone'>): void {
  applyTreeDelta(tree, { tree: run.tree_after, tree_gone: run.tree_after_gone });
}

/** The recorder's escape of a file's own placeholder spellings (record_test.go recLiteral). */
const LITERAL = /<(tmp|repo|PATH|port|now|sha256|n|lt)>/g;

/** The roots a tree lives under, as the replay lays them out, with the subtrees the recorder skips. */
function treeRoots(tree: ReadonlyMap<string, TreeEntry>, L: Layout): Map<string, string[]> {
  const roots = new Map<string, string[]>();
  for (const p of tree.keys()) {
    const root = rootOf(p, L);
    if (root !== undefined && !roots.has(root)) roots.set(root, root === L.procHome ? [join(root, '.cache'), join(root, '.config', 'go')] : []);
  }
  return roots;
}

/** The trees under the given roots read back the way the recorder records them (normalized path → entry). */
function readTree(roots: ReadonlyMap<string, string[]>, L: Layout, keep: ReadonlySet<string>): Map<string, TreeEntry> {
  const out = new Map<string, TreeEntry>();
  const text = new TextDecoder('utf-8', { fatal: true });
  const walk = (path: string, skip: readonly string[], top: boolean) => {
    if (skip.includes(path)) return;
    let st;
    try {
      st = lstatSync(path);
    } catch {
      return;
    }
    const at = norm(path, L, keep);
    if (st.isSymbolicLink()) {
      out.set(at, { t: 'l', to: norm(readlinkSync(path).replace(LITERAL, '<lt>$1>'), L, keep) });
    } else if (st.isSocket()) {
      out.set(at, { t: 's' });
    } else if (st.isDirectory()) {
      if (!top || at !== '<tmp>') out.set(at, { t: 'd', m: st.mode & 0o777 });
      for (const name of readdirSync(path)) walk(join(path, name), skip, false);
    } else if (st.isFile()) {
      const raw = readFileSync(path);
      let c: string | undefined;
      try {
        c = text.decode(raw);
      } catch {
        // not UTF-8
      }
      out.set(at, c !== undefined ? { t: 'f', m: st.mode & 0o777, c: norm(c.replace(LITERAL, '<lt>$1>'), L, keep) } : { t: 'f', m: st.mode & 0o777, b64: raw.toString('base64') });
    }
  };
  for (const [root, skip] of roots) {
    if (root === L.nnnRoot) {
      // a t.TempDir's own dirs (<tmp>/<NNN>), not the (sub)test dir holding them
      let names: string[] = [];
      try {
        names = readdirSync(root);
      } catch {
        // none
      }
      for (const n of names) walk(join(root, n), skip, false);
    } else {
      walk(root, skip, true);
    }
  }
  return out;
}

/** How a recorded entry and a read-back entry differ (null = alike); sockets are the engines', not judged. */
function entryDiff(want: TreeEntry, got: TreeEntry): string | null {
  if (want.t !== got.t) return `want a ${want.t} entry, got a ${got.t}`;
  if (want.t === 'l') return want.to === got.to ? null : `symlink target: want ${JSON.stringify(want.to)}, got ${JSON.stringify(got.to)}`;
  if (want.m !== undefined && want.m !== got.m) return `mode: want ${want.m.toString(8)}, got ${(got.m ?? 0).toString(8)}`;
  if (want.t !== 'f') return null;
  if (want.c !== undefined && got.c !== undefined) return compareStream('content', want.c, got.c);
  if (want.b64 !== undefined) return want.b64 === got.b64 ? null : 'content: the bytes differ';
  return want.c === undefined && want.b64 === undefined ? null : 'content: want text, got bytes';
}

/** The trees under the roots of a recorded tree (after a run), read back from the disk the way the recorder records them. */
export function readBack(after: ReadonlyMap<string, TreeEntry>, L: Layout, keep: ReadonlySet<string>): Map<string, TreeEntry> {
  return readTree(treeRoots(after, L), L, keep);
}

/**
 * Every path where the recorded tree after a run (want) and the trees read back (got) differ, with how: a dir
 * holding a recorded entry existed, recorded or not, and a dir the replay itself made (made: a working directory
 * only the CLI's cwd seam named) is not a write; sockets are the engines', not judged.
 */
function writeDiffs(want: ReadonlyMap<string, TreeEntry>, got: ReadonlyMap<string, TreeEntry>, made: readonly string[]): { path: string; w?: TreeEntry; g?: TreeEntry; why: string }[] {
  const holders = new Set<string>();
  for (const p of [...want.keys(), ...made.map((m) => m + '/x')]) for (let d = dirname(p); d.includes('/') && !holders.has(d); d = dirname(d)) holders.add(d);
  const out: { path: string; w?: TreeEntry; g?: TreeEntry; why: string }[] = [];
  for (const p of [...new Set([...want.keys(), ...got.keys()])].sort()) {
    const w = want.get(p);
    const g = got.get(p);
    if (w?.t === 's' || g?.t === 's') continue;
    if (w === undefined && g?.t === 'd' && holders.has(p)) continue;
    if (w === undefined) out.push({ path: p, g: g as TreeEntry, why: `the recorded run left none (got a ${g?.t} entry)` });
    else if (g === undefined) out.push({ path: p, w, why: `missing (the recorded run left a ${w.t} entry)` });
    else {
      const d = entryDiff(w, g);
      if (d) out.push({ path: p, w, g, why: d });
    }
  }
  return out;
}

/**
 * The run's writes checked: the trees read back after the run (got, default read now) against the recorded tree
 * after it (before + tree_after). A path either side has and the other lacks, or that differs, is a problem.
 * made = dirs the replay itself made (a working directory only the CLI's cwd seam named): not the run's writes.
 */
export function checkWrites(
  after: ReadonlyMap<string, TreeEntry>,
  L: Layout,
  keep: ReadonlySet<string>,
  made: readonly string[] = [],
  got: ReadonlyMap<string, TreeEntry> = readBack(after, L, keep),
): string[] {
  return writeDiffs(after, got, made).map((d) => `write ${d.path}: ${d.why}`);
}

/**
 * A run's own writes re-recorded (record.ts): its recorded tree_after / tree_after_gone with every path
 * checkWrites would report taken from the trees read back after the run (got) — an entry the run left that the
 * recording lacks or holds otherwise is recorded as left, a recorded entry the run did not leave is dropped (and
 * recorded as removed when it was there before the run). The paths the replay already accepts stay as recorded.
 */
export function recordWrites(
  before: ReadonlyMap<string, TreeEntry>,
  run: Pick<RunRec, 'tree_after' | 'tree_after_gone'>,
  got: ReadonlyMap<string, TreeEntry>,
  made: readonly string[] = [],
): { tree_after: Record<string, TreeEntry>; tree_after_gone: string[] } {
  const want = new Map(before);
  applyAfterDelta(want, run);
  const after: Record<string, TreeEntry> = { ...(run.tree_after ?? {}) };
  const gone = new Set(run.tree_after_gone ?? []);
  for (const d of writeDiffs(want, got, made)) {
    const was = before.get(d.path);
    gone.delete(d.path);
    if (d.g !== undefined) {
      // left as it was before the run: not the run's write
      if (was !== undefined && entryDiff(was, d.g) === null) delete after[d.path];
      else after[d.path] = d.g;
    } else {
      delete after[d.path];
      if (before.has(d.path)) gone.add(d.path);
    }
  }
  const sorted: Record<string, TreeEntry> = {};
  for (const p of Object.keys(after).sort()) sorted[p] = after[p] as TreeEntry;
  return { tree_after: sorted, tree_after_gone: [...gone].sort() };
}

/** The tree's unix sockets a fake engine stands in for (named *.sock: the tests' fakes, not a tmux server). */
export function treeSockets(tree: ReadonlyMap<string, TreeEntry>): string[] {
  return [...tree].filter(([p, e]) => e.t === 's' && p.endsWith('.sock')).map(([p]) => p);
}

/** Whether a recorded path lies in the trees the recording carries (a t.TempDir, the process home, a /tmp dir). */
export function inTrees(p: string): boolean {
  return p.startsWith('<tmp>/') || p === PROC_HOME || p.startsWith(PROC_HOME + '/') || RAND_ROOT.test(p);
}

/** The replay dir a recorded tree path lives under: the (sub)test's <tmp>, the process home or a /tmp dir. */
function rootOf(p: string, L: Layout): string | undefined {
  if (p.startsWith('<tmp>/')) return L.nnnRoot;
  if (p === PROC_HOME || p.startsWith(PROC_HOME + '/')) return L.procHome;
  const m = RAND_ROOT.exec(p);
  return m ? fill(m[0], L) : undefined;
}

/** Makes the disk under the tree's roots exactly the recorded tree (sockets aside: the engines make them). */
export function syncTree(tree: ReadonlyMap<string, TreeEntry>, L: Layout): void {
  const want = new Map<string, TreeEntry>();
  const roots = new Set<string>();
  for (const [p, e] of tree) {
    const root = rootOf(p, L);
    if (root === undefined) continue;
    roots.add(root);
    want.set(fill(p, L), e);
  }
  for (const root of roots) prune(root, want);
  const dirs: [string, number][] = [];
  for (const [path, e] of [...want].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (e.t === 'd') {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      dirs.push([path, e.m ?? 0o755]);
      continue;
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (e.t === 'f') {
      const body = e.c !== undefined ? fillTreeText(e.c, L) : e.b64 !== undefined ? Buffer.from(e.b64, 'base64') : '';
      rmSync(path, { force: true });
      writeFileSync(path, body);
      chmodSync(path, e.m ?? 0o644);
    } else if (e.t === 'l') {
      const to = fillTreeText(e.to ?? '', L);
      let same = false;
      try {
        same = lstatSync(path).isSymbolicLink() && readlinkSync(path) === to;
      } catch {
        // absent
      }
      if (!same) {
        rmSync(path, { recursive: true, force: true });
        symlinkSync(to, path);
      }
    }
  }
  // modes last, deepest first: a read-only dir must not stop the writes beneath it
  for (const [path, m] of dirs.reverse()) chmodSync(path, m);
}

/** Removes what lies under dir that the tree does not have (or has as another kind). */
function prune(dir: string, want: ReadonlyMap<string, TreeEntry>): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    const e = want.get(path);
    const st = lstatSync(path);
    const kind = st.isSymbolicLink() ? 'l' : st.isDirectory() ? 'd' : st.isSocket() ? 's' : 'f';
    if (e === undefined || e.t !== kind) {
      rmSync(path, { recursive: true, force: true });
    } else if (kind === 'd') {
      prune(path, want);
    }
  }
}
