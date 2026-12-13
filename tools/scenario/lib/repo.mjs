import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { repoCloneDir } from '@polyforge/workspace';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function createRepo() {
  const home = mkdtempSync(join(tmpdir(), 'scenario-repo-'));
  function remove() {
    const trace = join(home, 'frozen-reads.jsonl');
    try {
      if (existsSync(trace)) process.stdout.write(readFileSync(trace));
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
  const repo = repoCloneDir(home, 'project');
  const red = join(home, 'red');
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env });
  try {
    mkdirSync(repo, { recursive: true });
    git('init', '-q', '-b', 'main');
    git('config', '--global', 'user.name', 'Scenario');
    git('config', '--global', 'user.email', 'fixture@example.invalid');
    // A fresh clone must see the same switch without extra step environment variables.
    const path = red.replaceAll("'", "'\\''");
    writeFileSync(join(repo, 'check'), `#!/bin/sh\nif [ -f '${path}' ]; then\n  echo red\n  exit 1\nfi\necho green\n`, { mode: 0o755 });
    git('add', 'check');
    git('commit', '-qm', 'Seed scenario');
    return {
      repo, env, remove,
      setRed(value) {
        if (value) writeFileSync(red, '');
        else rmSync(red, { force: true });
      },
    };
  } catch (error) {
    remove();
    throw error;
  }
}
