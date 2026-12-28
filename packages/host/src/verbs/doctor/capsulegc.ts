// A repository declares the directories that hold only rebuildable build products; `pf doctor` may remove those from
// capsules. A removal takes only a directory whose content is all git-ignored, with no nested repository and no symlink
// on its path.
// Node cannot remove relative to an open directory, so remove() checks every path component again right before an rm
// that never follows a symlink.

import { lstatSync, rmSync } from 'node:fs';
import { posix } from 'node:path';
import { join } from 'node:path';
import { missing, pathError, walkDir } from './gofs.ts';
import type { Env } from './ladder.ts';
import { probeGit } from './proc.ts';

/** relative to the repository's root */
export const ConfPath = '.polyforge/capsule-gc.conf';

function pathClean(p: string): string {
  if (p === '') return '.';
  let c = posix.normalize(p);
  if (c.length > 1 && c.endsWith('/')) c = c.slice(0, -1);
  return c;
}

/**
 * One `rebuild_dir=<directory>` per line, relative to the repository's root; `#` comments and blank lines are ignored.
 * One unknown key or unsafe entry rejects the whole declaration.
 */
export function parseDeclaration(raw: string): string[] {
  const dirs: string[] = [];
  raw.split('\n').forEach((line, i) => {
    const t = line.trim();
    if (t === '' || t.startsWith('#')) return;
    const eq = t.indexOf('=');
    const key = eq >= 0 ? t.slice(0, eq) : t;
    const value = eq >= 0 ? t.slice(eq + 1) : '';
    const bad = (reason: string) => new Error(`capsule-gc declaration line ${i + 1} (${line}): ${reason}`);
    if (eq < 0 || key !== 'rebuild_dir') throw bad('not a rebuild_dir line');
    if (value === '') throw bad('no directory');
    if (/[ \t\r\n\x00\\]/.test(value)) throw bad('not a directory literal');
    if (value.startsWith('/') || pathClean(value) !== value || value === '.' || value === '..' || value.startsWith('../')) {
      throw bad('not a repository-root-relative directory literal');
    }
    for (const d of dirs) {
      if (d === value) throw bad('the same directory is declared twice');
      if (d.startsWith(value + '/') || value.startsWith(d + '/')) throw bad('declared directories overlap');
    }
    dirs.push(value);
  });
  return dirs;
}

export interface Declaration {
  /** relative to the repository's root, in the file's order */
  dirs: string[];
  /** the ref the bytes were read at */
  ref: string;
  /** the commit the ref resolved to */
  sha: string;
}

/** As recorded locally: no network. */
export async function defaultBranch(env: Env, root: string): Promise<string> {
  const ref = (await probeGit(env, root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')).trim();
  if (ref === '') throw new Error('git symbolic-ref --short refs/remotes/origin/HEAD: no default branch recorded');
  return ref;
}

/** ref "" = the default branch. Null when the repository has no such file; one that does not parse throws. */
export async function readCommitted(env: Env, root: string, ref: string): Promise<Declaration | null> {
  if (ref === '') ref = await defaultBranch(env, root);
  const sha = await probeGit(env, root, 'rev-parse', ref);
  const kind = (await probeGit(env, root, 'ls-tree', '--format=%(objecttype)', ref, '--', ConfPath)).trim();
  if (kind === '') return null;
  if (kind !== 'blob') throw new Error(`${ConfPath} at ${ref} is a ${kind}, not the declaration file`);
  const raw = await probeGit(env, root, 'show', ref + ':' + ConfPath);
  return { dirs: parseDeclaration(raw), ref, sha: sha.trim() };
}

export interface Target {
  rel: string;
  /** of the regular files under it, logical bytes */
  size: number;
  /** "" = a removal may take it; else why not */
  skip: string;
}

/** A nested repository under a declared directory. */
class GCMetadataError extends Error {}

/** Null when the declared directory is not there. A probe that could not be made throws. */
export async function probe(env: Env, root: string, rel: string): Promise<Target | null> {
  let cur = root;
  for (const c of rel.split('/')) {
    if (c === '.git') return { rel, size: 0, skip: "the repository's own git metadata" };
    cur = join(cur, c);
    let st;
    try {
      st = lstatSync(cur);
    } catch (e) {
      if (missing(e)) return null;
      throw pathError('lstat', cur, e);
    }
    if (st.isSymbolicLink()) return { rel, size: 0, skip: 'a symlinked path component' };
    if (!st.isDirectory()) return { rel, size: 0, skip: 'not a directory' };
  }
  if ((await probeGit(env, root, 'ls-files', '-z', '--', rel)).length > 0) return { rel, size: 0, skip: 'tracked files under it' };
  if ((await probeGit(env, root, 'ls-files', '-z', '--others', '--exclude-standard', '--', rel)).length > 0) {
    return { rel, size: 0, skip: 'untracked files not ignored under it' };
  }
  let size = 0;
  const err = walkDir(cur, (p, e, werr) => {
    if (werr !== null) return werr;
    if (e !== null && e.name === '.git') return new GCMetadataError('git metadata under a declared directory');
    if (e !== null && e.isFile) {
      try {
        size += lstatSync(p).size;
      } catch (x) {
        return pathError('lstat', p, x);
      }
    }
    return undefined;
  });
  if (err instanceof GCMetadataError) return { rel, size: 0, skip: 'a nested repository under it' };
  if (err !== null) throw err;
  return { rel, size, skip: '' };
}

/** Refuses any path that leaves the clone or crosses a symlink. */
export function remove(root: string, rel: string): void {
  try {
    if (!lstatSync(root).isDirectory()) throw new Error(`openat ${root}: not a directory`);
  } catch (e) {
    if (e instanceof Error && !('code' in e)) throw e;
    throw pathError('openat', root, e);
  }
  if (rel.startsWith('/') || rel.split('/').includes('..')) throw new Error(`openat ${rel}: path escapes from parent`);
  let cur = root;
  for (const c of rel.split('/')) {
    cur = join(cur, c);
    let st;
    try {
      st = lstatSync(cur);
    } catch (e) {
      if (missing(e)) return;
      throw pathError('lstat', cur, e);
    }
    if (st.isSymbolicLink() && cur !== join(root, rel)) throw new Error(`openat ${rel}: path escapes from parent`);
    if (!st.isDirectory() && cur !== join(root, rel)) throw pathError('openat', rel, Object.assign(new Error(), { code: 'ENOTDIR' }));
  }
  try {
    rmSync(join(root, rel), { recursive: true, force: true });
  } catch (e) {
    throw pathError('unlinkat', rel, e);
  }
}
