// head_clone.ts — before an analysis task's run, a clone of each repository's default-branch head in the task's own
// scratch directory (scratch/tasks/<task id>/head/<repo>): the workspace's clone may sit on any branch, and the
// analysis must read the code a change would start from. Before the first clone the workspace clone fetches the
// remote's default branch into its remote-tracking refs only; a failed refresh keeps the cached head, logs one line
// and is recorded beside the clone so the prompt can mark it. `git clone --shared` borrows the workspace clone's
// objects, so it is quick and the scratch retention removes it with the task's directory. Best effort: a repository
// that cannot be cloned is logged and left out, and the prompt then names none for it.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { errorText } from '@polyforge/kernel';
import { ScratchDir, ScratchTasksDir, isRepoClone, repoCloneDir } from '@polyforge/workspace';
import { command, runGit } from '../taskrepo/index.ts';
import type { TaskRecord as Task } from '@polyforge/session/service';
import type { AnalysisFace } from './face.ts';

const gitTimeoutMs = 120_000;
const defaultRefreshTimeoutMs = 30_000;
const refreshWaitDelayMs = 1_000;

/** One prepared clone. */
export interface HeadClone {
  repo: string;
  dir: string;
  /** the default branch ("" when the workspace clone records none: its HEAD was taken) */
  branch: string;
  commit: string;
  /** the remote default branch could not be fetched, so the clone holds the cached head */
  stale: boolean;
}

/** The directory the clones of task t live under. */
export function headCloneRoot(ws: string, taskID: string): string {
  return join(ws, ScratchDir, ScratchTasksDir, taskID, 'head');
}

const git = (dir: string, ...args: string[]) => runGit(dir, { timeoutMs: gitTimeoutMs, trim: true,
  error: (r, a) => new Error(`git ${a.join(' ')}: ${r.err!.message}: ${r.stderr.trim()}`) }, ...args);

/** A network git command bounded on its own process group, so a child holding the pipes cannot outlive the deadline. */
async function refreshGit(timeoutMs: number, dir: string, ...args: string[]): Promise<string> {
  const signal = AbortSignal.timeout(timeoutMs);
  const cmd = command(signal, null, dir, ...args);
  cmd.setpgid = true;
  cmd.waitDelayMs = refreshWaitDelayMs;
  const r = await cmd.run();
  if (r.err !== null) {
    const reason = signal.reason as { name?: string } | undefined;
    const timedOut = signal.aborted && reason?.name === 'TimeoutError';
    const err = new Error(`git ${args.join(' ')}: ${timedOut ? 'timed out' : r.err.message}: ${r.stderr.trim()}`);
    if (timedOut) err.name = 'TimeoutError';
    throw err;
  }
  return r.stdout.trim();
}

/** Git's ref-name rules that matter for a remote head branch; anything else is not a branch to fetch. */
function validBranchName(name: string): boolean {
  if (name === '' || name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') ||
    name.endsWith('.lock')) return false;
  if (name.includes('//') || name.includes('..') || name.includes('@{') || /[\x00-\x20\x7f~^:?*\[\\]/.test(name)) return false;
  return true;
}

/** The branch `git ls-remote --symref origin HEAD` names, or "" when it names no valid heads ref. */
function remoteHeadBranch(out: string): string {
  for (const line of out.split('\n')) {
    const m = /^ref:\s+(refs\/heads\/\S+)\tHEAD\s*$/.exec(line.trimEnd());
    if (m === null) continue;
    const name = m[1]!.slice('refs/heads/'.length);
    if (validBranchName(name)) return name;
  }
  return '';
}

/** One failed refresh's safe summary: the stage, never git's stderr (which may carry a remote address or credential). */
function refreshFailure(stage: string, err: unknown): string {
  return /deadline exceeded|timed out/i.test(errorText(err)) ? `${stage} timed out` : `${stage} failed`;
}

/**
 * Fetches only the remote default branch into src's remote-tracking refs. Answers the branch to read and whether it
 * was refreshed; on any failure the caller keeps its cached branch and the existing refs stay untouched.
 */
async function refreshDefaultBranch(src: string, cachedBranch: string, timeoutMs: number): Promise<{ branch: string; fresh: boolean; reason: string }> {
  let remote = '';
  try {
    remote = remoteHeadBranch(await refreshGit(timeoutMs, src, 'ls-remote', '--symref', 'origin', 'HEAD'));
  } catch (err) {
    return { branch: cachedBranch, fresh: false, reason: refreshFailure('git ls-remote', err) };
  }
  if (remote === '') return { branch: cachedBranch, fresh: false, reason: 'ls-remote named no default branch' };
  try {
    await refreshGit(timeoutMs, src, 'fetch', '--no-tags', '--no-prune', '--no-recurse-submodules', '--no-write-fetch-head',
      '--refmap=', 'origin', `+refs/heads/${remote}:refs/remotes/origin/${remote}`);
  } catch (err) {
    return { branch: cachedBranch, fresh: false, reason: refreshFailure('git fetch', err) };
  }
  return { branch: remote, fresh: true, reason: '' };
}

/**
 * The clones of t's ticket's repositories at their default branch's head, made once per task (a later call finds
 * them and reads them back). [] when the task's scratch directory does not exist.
 */
export async function prepareHeadClones(face: AnalysisFace, t: Task, refreshTimeoutMs = defaultRefreshTimeoutMs): Promise<HeadClone[]> {
  let ws: string;
  try {
    ws = face.ports.workspaceFor(t.spec.project);
  } catch {
    return [];
  }
  const root = headCloneRoot(ws, t.id);
  if (!existsSync(join(root, '..'))) return [];
  let names: string[] | null = null;
  try {
    names = await face.ports.claimRepoNames(t.spec.analysis_of ?? '', t.spec.project);
  } catch (err) {
    face.ports.log(`daemon: analysis ${t.id}: its repositories unread: ${errorText(err)} — no head clone`);
  }
  const out: HeadClone[] = [];
  for (const repo of names ?? []) {
    const src = repoCloneDir(ws, repo);
    if (!isRepoClone(src)) continue;
    const dir = join(root, repo);
    try {
      if (!isRepoClone(dir)) {
        let cachedBranch = '';
        try {
          cachedBranch = (await git(src, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')).replace(/^origin\//, '');
        } catch {
          cachedBranch = '';
        }
        const refreshed = await refreshDefaultBranch(src, cachedBranch, refreshTimeoutMs);
        const branch = refreshed.fresh ? refreshed.branch : cachedBranch;
        if (!refreshed.fresh) {
          face.ports.log(`daemon: analysis ${t.id}: ${repo}: default branch refresh failed (${refreshed.reason}); using cached head`);
        }
        const commit = await git(src, 'rev-parse', '--verify', (branch !== '' ? 'refs/remotes/origin/' + branch : 'HEAD') + '^{commit}');
        await git(src, 'clone', '-q', '--shared', '--no-checkout', src, dir);
        await git(dir, 'checkout', '-q', '--detach', commit);
        // the branch name and refresh outcome are kept beside the clone: a detached checkout records neither, and a
        // later prompt of the same task must keep the stale marking
        await git(dir, 'config', 'pf.headBranch', branch);
        await git(dir, 'config', 'pf.headFresh', refreshed.fresh ? '1' : '0');
      }
      out.push({
        repo, dir,
        branch: await git(dir, 'config', '--default', '', 'pf.headBranch'),
        commit: await git(dir, 'rev-parse', 'HEAD'),
        stale: (await git(dir, 'config', '--default', '1', 'pf.headFresh')) === '0',
      });
    } catch (err) {
      face.ports.log(`daemon: analysis ${t.id}: no head clone of ${repo}: ${errorText(err)}`);
    }
  }
  return out;
}

/** The prompt section naming the clones ("" = none). */
export function headClonesSection(clones: HeadClone[]): string {
  if (clones.length === 0) return '';
  const rows = clones.map((c) => `- \`${c.repo}\`：\`${c.dir}\`（${c.branch !== '' ? c.branch : 'HEAD'} @ ${c.commit.slice(0, 12)}${c.stale ? '；未能刷新，可能不是最新' : ''}）`);
  return '# 默认分支的只读副本\n\n' +
    '主机已把各仓库默认分支的提交克隆在本任务的 scratch 目录里（未能刷新远端默认分支的仓库见下方标注）。读代码、核对路径以它为准（工作区里的 clone 可能停在别的分支）。' +
    '副本只读：不在里面改文件、不提交；要跑原型时，从副本再克隆一份到 scratch 目录里去改。\n\n' + rows.join('\n') + '\n';
}
