import { existsSync, readdirSync } from 'node:fs';
import { readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DirRepos } from '@polyforge/contract/host';
import { errorText } from '@polyforge/kernel';
import { isRepoClone, repoCloneDir } from './layout/index.ts';

type GitRead = (dir: string, ...args: string[]) => Promise<string>;

export async function unpushedWork(capsuleDir: string, git: GitRead): Promise<string> {
  const repos = join(capsuleDir, DirRepos);
  if (!existsSync(repos)) return '';
  let entries;
  try { entries = readdirSync(repos, { withFileTypes: true }); }
  catch (error) { return `repos/ unreadable: ${errorText(error)}`; }
  const ws = dirname(dirname(capsuleDir));
  for (const { name } of entries.filter(e => e.isDirectory() && !e.name.startsWith('.'))) {
    const clone = join(repos, name);
    if (!isRepoClone(clone)) continue;
    const reason = await cloneWork(clone, repoCloneDir(ws, name), git).catch(errorText);
    if (reason) return `${name}: ${reason}`;
  }
  return '';
}

const status = ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'];

async function cloneWork(clone: string, upstream: string, git: GitRead): Promise<string> {
  if ((await git(clone, ...status)).trim()) return 'uncommitted changes';
  const trees = (await git(clone, 'worktree', 'list', '--porcelain')).split('\n')
    .filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length)).slice(1);
  for (const tree of trees.filter(existsSync)) {
    if ((await git(tree, ...status)).trim()) return `uncommitted changes in ${tree}`;
  }
  const commits = (await git(clone, 'rev-list', '--exclude=refs/tags/*', '--all', '--not', '--remotes')).split(/\s+/).filter(Boolean);
  if (!commits.length) return '';
  const left = await git(upstream, 'rev-list', '--count', ...commits, '--not', '--remotes').catch(() => 'unknown');
  return Number(left) === 0 ? '' : 'commits on no remote-tracking ref';
}

/** They lose their names first, so no reader takes a half-deleted one for a clone; repos/ is all the capsule's own git ignores. */
export async function removeRepos(capsuleDir: string): Promise<void> {
  const repos = join(capsuleDir, DirRepos);
  if (!existsSync(repos)) return;
  for (const name of await readdir(repos)) {
    if (!name.startsWith('.')) await rename(join(repos, name), join(repos, `.${name}.removed`));
  }
  await rm(repos, { recursive: true, force: true });
}
