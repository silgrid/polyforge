// gitident.ts — `pf doctor`'s "git identity" row (polyforge#286 dev.30 GITID; dev.29 G9: a station HOME with no git
// identity failed every capsule commit and seal push, and no row said so). Host-level, warn-only. It warns when
// ~/.gitconfig names no default user.name/user.email (the capsule's own commits, whose remote is the AIHub, take
// it), when a git older than 2.36 meets includeIf "hasconfig:remote.*.url:…" rules it ignores, and when a clone
// under any Cell's mapped workspace (.repo/<name>, each directory once) resolves no committer identity from its
// remote (`git var GIT_COMMITTER_IDENT`, as a commit would). The probes run git the way the engine's capsule commit
// does — the invocation's HOME, system config read — with every inherited GIT_* stripped and the hardening
// flags pinned (a clone's config starts no program). The settings page 「设置 › 主机 › Git 与 GitHub」 writes the rules.

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePath } from '../../../../settings/src/index.ts';
import { environ } from '@polyforge/kernel';
import { isRepoClone } from '../../../../workspace/src/index.ts';
import { readDir } from './gofs.ts';
import type { DoctorRun } from './ladder.ts';
import { gitTimeoutMs, hardening, runProc, type ProcResult } from './proc.ts';
import { capRows, type Row } from './report.ts';
import { seams } from './seams.ts';

/** Where the owner sets the identity. */
export const gitIdentityPage = '设置 › 主机 › Git 与 GitHub';
const hasconfigMinimum = [2, 36] as const;

/** `git version 2.43.0` → whether includeIf hasconfig:remote.*.url works (2.36+); an unreadable version counts as new enough. */
export function supportsHasconfig(version: string): boolean {
  const m = /(\d+)\.(\d+)/.exec(version);
  if (!m) return true;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > hasconfigMinimum[0] || (major === hasconfigMinimum[0] && minor >= hasconfigMinimum[1]);
}

/** The probes' environment: the invocation's minus every GIT_* and LC_ALL, no prompt, LC_ALL=C. */
function identityEnv(r: DoctorRun): string[] {
  const out = environ(r.env).filter((kv) => !kv.startsWith('GIT_') && !kv.startsWith('LC_ALL='));
  out.push('GIT_TERMINAL_PROMPT=0', 'LC_ALL=C', ...seams.identityEnv);
  return out;
}

function git(r: DoctorRun, dir: string, ...args: string[]): Promise<ProcResult> {
  return runProc('git', [...hardening, ...args], { dir, env: identityEnv(r), timeoutMs: gitTimeoutMs, selfPath: r.env.PATH ?? '' });
}

/** The last non-empty line of a git's stderr, else its error text. */
function said(p: ProcResult): string {
  return p.stderr.trim().split('\n').filter((l) => l.trim() !== '').at(-1)?.trim() || p.err;
}

/** The existing mapped workspace directories of every Cell (r.dirs), else this run's present ones. */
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

/** The clones directly under ws/.repo/ (none without a readable .repo/). */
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
