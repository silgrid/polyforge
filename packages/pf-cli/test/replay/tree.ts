// tree.ts — a recorded run's directory trees (polyforge#286 dev.29 CREC; record_test.go recPre). The recording
// carries, per run, the trees the Go test had built before the run — its t.TempDirs (<tmp>/<NNN>/...), the
// /tmp dirs it registered (/tmp/<prefix>-<n>/...) and testenv's process home (/tmp/pf-test-home-<n>/...) — as
// the whole tree on a test's first run and a delta (tree + tree_gone) on each later one. The replay folds the
// deltas up in run order and, before each run it executes, syncs the disk to that tree exactly: what an earlier
// run left that the recording does not have goes, what it has is written back. Sockets are left to the engines.
// A file's own placeholder spelling (an AGENTS.md naming `.repo/<repo>/`) is recorded escaped as <lt>repo>
// (record_test.go recLiteral): the placeholders are filled first, then <lt> turns back into <.

import { chmodSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RunRec, TreeEntry } from './golden.ts';
import { fill, type Layout } from './normalize.ts';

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

/** The tree's unix sockets a fake engine stands in for (named *.sock: the tests' fakes, not a tmux server). */
export function treeSockets(tree: ReadonlyMap<string, TreeEntry>): string[] {
  return [...tree].filter(([p, e]) => e.t === 's' && p.endsWith('.sock')).map(([p]) => p);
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
