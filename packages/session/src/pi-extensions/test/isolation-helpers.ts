// Temporary git repositories for the isolation tests (SA4).
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { later } from '../../../../../apps/workstation/service/test/fixtures/teardown.ts';

type Context = { after(fn: () => unknown): void };

export const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', '-c', 'init.defaultBranch=main', '-C', cwd, ...args],
    { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).trim();

/** A workstation root with a workspace `ws` holding a committed repository `ws/repo` (README.md, src/a.txt). */
export async function workstation(t: Context) {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'pf-isolation-')));
  later(t, () => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'ws', 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  gitIn(repo, 'init', '-q');
  writeFileSync(join(repo, 'README.md'), 'parent\n');
  writeFileSync(join(repo, 'src', 'a.txt'), 'a\n');
  gitIn(repo, 'add', '.');
  gitIn(repo, 'commit', '-qm', 'initial');
  return { root, repo, head: gitIn(repo, 'rev-parse', 'HEAD') };
}
