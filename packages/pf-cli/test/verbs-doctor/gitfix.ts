// gitfix.ts — real git repositories inside the test's temp dirs (Go:
// doctor_repos_test.go reposGit/reposClone/reposDirty). The fixtures write;
// the doctor's probe layer under test never does.

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Temps } from './helpers.ts';

/** One repository-shaping git command (fails the test on error). */
export function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: dir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'pf-test',
      GIT_AUTHOR_EMAIL: 'pf-test@invalid',
      GIT_COMMITTER_NAME: 'pf-test',
      GIT_COMMITTER_EMAIL: 'pf-test@invalid',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Go reposClone: ws/.repo/<name> as a clone of a fresh bare remote, on branch, pushed (clean until dirtied). */
export function reposClone(t: Temps, ws: string, name: string, branch: string): string {
  const bare = t.dir('c8-bare-');
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  const dir = join(ws, '.repo', name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'deploy.sh'), '#!/bin/sh\necho deploy\n', { mode: 0o644 });
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'remote', 'add', 'origin', bare);
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  if (branch !== 'main') {
    git(dir, 'checkout', '-q', '-b', branch);
    git(dir, 'push', '-q', '-u', 'origin', branch);
  }
  return dir;
}

/** Go reposDirty: modifies the tracked deploy.sh. */
export function reposDirty(dir: string): void {
  writeFileSync(join(dir, 'deploy.sh'), '#!/bin/sh\necho hand edit\n', { mode: 0o644 });
}
