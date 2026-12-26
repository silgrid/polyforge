// unpushed.ts — whether a capsule's repository clones hold work that exists nowhere else, and their removal. Both sides
// skip dot names: under repos/ those are removals (and clones) a stop cut short.

import { existsSync, readdirSync } from 'node:fs';
import { readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DirRepos } from '@polyforge/contract/host';
import { errorText } from '@polyforge/kernel';
import { isRepoClone, repoCloneDir } from './layout/index.ts';

/** One read-only git command in dir: its stdout, or a rejection. */
type GitRead = (dir: string, ...args: string[]) => Promise<string>;

/**
 * Why a capsule's clones must stay ("" = they hold nothing that is not pushed): an uncommitted change, or a commit no
 * remote-tracking ref of the clone or of the workspace's own clone carries. It fetches nothing; what cannot be read stays.
 */
export async function unpushedWork(capsuleDir: string, git: GitRead): Promise<string> {
  const repos = join(capsuleDir, DirRepos);
  if (!existsSync(repos)) return '';
  let entries;
  try { entries = readdirSync(repos, { withFileTypes: true }); }
  catch (error) { return `repos/ unreadable: ${errorText(error)}`; }
  // <ws>/capsules/<name>: <ws>/.repo/<name> is the clone the workspace keeps fetched
  const ws = dirname(dirname(capsuleDir));
  for (const { name } of entries.filter(e => e.isDirectory() && !e.name.startsWith('.'))) {
    const clone = join(repos, name);
    if (!isRepoClone(clone)) continue;
    const reason = await cloneWork(clone, repoCloneDir(ws, name), git).catch(errorText);
    if (reason) return `${name}: ${reason}`;
  }
  return '';
}

// The user's own settings can hide new files and changed submodules from a plain status.
const status = ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'];

async function cloneWork(clone: string, upstream: string, git: GitRead): Promise<string> {
  if ((await git(clone, ...status)).trim()) return 'uncommitted changes';
  // The clone itself is listed first; a worktree linked to it can lie anywhere, and is of no use without it.
  const trees = (await git(clone, 'worktree', 'list', '--porcelain')).split('\n')
    .filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length)).slice(1);
  for (const tree of trees.filter(existsSync)) {
    if ((await git(tree, ...status)).trim()) return `uncommitted changes in ${tree}`;
  }
  // A tag is no work: a release's commit is often on no branch, and every clone brings it.
  const commits = (await git(clone, 'rev-list', '--exclude=refs/tags/*', '--all', '--not', '--remotes')).split(/\s+/).filter(Boolean);
  if (!commits.length) return '';
  // The workspace's clone fails on a commit it has never seen.
  const left = await git(upstream, 'rev-list', '--count', ...commits, '--not', '--remotes').catch(() => 'unknown');
  return Number(left) === 0 ? '' : 'commits on no remote-tracking ref';
}

/** Deletes a capsule's clones. They lose their names first, so no reader takes a half-deleted one for a clone; the new names stay under repos/, the one directory the capsule's own git ignores. */
export async function removeRepos(capsuleDir: string): Promise<void> {
  const repos = join(capsuleDir, DirRepos);
  if (!existsSync(repos)) return;
  for (const name of await readdir(repos)) {
    if (!name.startsWith('.')) await rename(join(repos, name), join(repos, `.${name}.removed`));
  }
  await rm(repos, { recursive: true, force: true });
}
