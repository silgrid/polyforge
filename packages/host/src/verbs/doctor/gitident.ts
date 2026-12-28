// The "git identity" row; warns only. It asks each clone who a commit would be by, running git as the capsule commit
// does: the invocation's HOME, system config read, every inherited GIT_* stripped, and the hardening flags pinned so a
// clone's config starts no program.

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePath } from '@polyforge/settings';
import { environ } from '@polyforge/kernel';
import { isRepoClone } from '@polyforge/workspace';
import { readDir } from './gofs.ts';
import { supportsHasconfig } from '../../git-identity.ts';
import type { DoctorRun } from './ladder.ts';
import { gitTimeoutMs, hardening, runProc, type ProcResult } from './proc.ts';
import { capRows, type Row } from './report.ts';
import { seams } from './seams.ts';

export const gitIdentityPage = '设置 › 主机 › Git 与 GitHub';

/** Every inherited GIT_* and LC_ALL dropped. */
function identityEnv(r: DoctorRun): string[] {
  const out = environ(r.env).filter((kv) => !kv.startsWith('GIT_') && !kv.startsWith('LC_ALL='));
  out.push('GIT_TERMINAL_PROMPT=0', 'LC_ALL=C', ...seams.identityEnv);
  return out;
}

function git(r: DoctorRun, dir: string, ...args: string[]): Promise<ProcResult> {
  return runProc('git', [...hardening, ...args], { dir, env: identityEnv(r), timeoutMs: gitTimeoutMs, selfPath: r.env.PATH ?? '' });
}

/** The last non-empty stderr line, else the error text. */
function said(p: ProcResult): string {
  return p.stderr.trim().split('\n').filter((l) => l.trim() !== '').at(-1)?.trim() || p.err;
}

/** Of every Cell (r.dirs), else this run's. */
function workspaceDirs(r: DoctorRun): string[] {
  const dirs = r.dirs !== null ? [...r.dirs.keys()] : r.present.map((ws) => resolvePath(ws));
  return dirs.filter((d) => {
    try {
      return statSync(d).isDirectory();
    } catch {
      return false;
    }
  });
}

/** None without a readable .repo/. */
function clones(ws: string): string[] {
  try {
    return readDir(join(ws, '.repo')).map((e) => join(ws, '.repo', e.name)).filter(isRepoClone);
  } catch {
    return [];
  }
}

export async function gitIdentityCheck(r: DoctorRun): Promise<Row> {
  if ((r.env.HOME ?? '') === '') return ['skip', 'not run: HOME is not set (git reads the default identity from ~/.gitconfig)'];
  const v = await git(r, '/', 'version');
  if (v.err !== '') return ['warn', `git does not run (${said(v)}) — capsule commits and seal pushes need it`];
  const version = v.stdout.trim().replace(/^git version\s+/, '');
  const problems: string[] = [];

  // outside any repository: the identity every commit falls back to
  const get = async (key: string): Promise<string> => {
    const p = await git(r, '/', 'config', '--global', '--includes', '--get', key);
    return p.err === '' ? p.stdout.trim() : '';
  };
  const name = await get('user.name');
  const email = await get('user.email');
  const missing = [...(name === '' ? ['user.name'] : []), ...(email === '' ? ['user.email'] : [])];
  if (missing.length > 0) {
    problems.push(
      `no default git identity (${missing.join(', ')}) in ~/.gitconfig — the capsule's own commits (their remote is the AIHub) and the seal pushes fail with "Author identity unknown"; set it in ${gitIdentityPage} or with git config --global user.name / user.email`,
    );
  }

  const rules = await git(r, '/', 'config', '--global', '--get-regexp', '^includeif\\.hasconfig:remote\\.');
  if (rules.err === '' && rules.stdout.trim() !== '' && !supportsHasconfig(version)) {
    problems.push(`git ${version} is older than 2.36: the includeIf "hasconfig:remote.*.url:…" rules in ~/.gitconfig are ignored and every repository takes the default identity — update git (the host image)`);
  }

  let resolved = 0;
  const failed: string[] = [];
  for (const ws of workspaceDirs(r)) {
    for (const dir of clones(ws)) {
      const p = await git(r, dir, 'var', 'GIT_COMMITTER_IDENT');
      if (p.err === '') resolved++;
      else failed.push(`${dir}: ${said(p)}`);
    }
  }
  if (failed.length > 0) {
    problems.push(`${failed.length} repository clone(s) resolve no committer identity from their remote: ${capRows(failed).join(', ')} — set a default identity or a rule for their remote in ${gitIdentityPage}`);
  }
  if (problems.length > 0) return ['warn', problems.join('; ')];
  return ['pass', `default identity ${name} <${email}>; ${resolved} repository clone(s) resolve a committer identity`];
}
