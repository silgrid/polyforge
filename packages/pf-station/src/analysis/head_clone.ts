// head_clone.ts — before an analysis task's run, a clone of each repository's default-branch head in the task's own
// scratch directory (scratch/tasks/<task id>/head/<repo>): the workspace's clone may sit on any branch, and the
// analysis must read the code a change would start from. `git clone --shared` borrows the workspace clone's objects,
// so it is quick and the scratch retention removes it with the task's directory. Best effort: a repository that
// cannot be cloned is logged and left out, and the prompt then names none for it.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { errorText } from '@polyforge/kernel';
import { ScratchDir, ScratchTasksDir, isRepoClone, repoCloneDir } from '../../../workspace/src/index.ts';
import { command } from '@polyforge/pf-engine/taskrepo';
import type { Task } from '../../../session/src/task/index.ts';
import type { AnalysisFace } from './face.ts';

const gitTimeoutMs = 120_000;

/** One prepared clone. */
export interface HeadClone {
  repo: string;
  dir: string;
  /** the default branch ("" when the workspace clone records none: its HEAD was taken) */
  branch: string;
  commit: string;
}

/** The directory the clones of task t live under. */
export function headCloneRoot(ws: string, taskID: string): string {
  return join(ws, ScratchDir, ScratchTasksDir, taskID, 'head');
}

async function git(dir: string, ...args: string[]): Promise<string> {
  const r = await command(AbortSignal.timeout(gitTimeoutMs), null, dir, ...args).run();
  if (r.err !== null) throw new Error(`git ${args.join(' ')}: ${r.err.message}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/**
 * The clones of t's ticket's repositories at their default branch's head, made once per task (a later call finds
 * them and reads them back). [] when the task's scratch directory does not exist.
 */
export async function prepareHeadClones(face: AnalysisFace, t: Task): Promise<HeadClone[]> {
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
        let branch = '';
        try {
          branch = (await git(src, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')).replace(/^origin\//, '');
        } catch {
          branch = '';
        }
        const commit = await git(src, 'rev-parse', '--verify', (branch !== '' ? 'refs/remotes/origin/' + branch : 'HEAD') + '^{commit}');
        await git(src, 'clone', '-q', '--shared', '--no-checkout', src, dir);
        await git(dir, 'checkout', '-q', '--detach', commit);
        // the branch name is kept beside the clone: a detached checkout does not record it
        await git(dir, 'config', 'pf.headBranch', branch);
      }
      out.push({ repo, dir, branch: await git(dir, 'config', '--default', '', 'pf.headBranch'), commit: await git(dir, 'rev-parse', 'HEAD') });
    } catch (err) {
      face.ports.log(`daemon: analysis ${t.id}: no head clone of ${repo}: ${errorText(err)}`);
    }
  }
  return out;
}

/** The prompt section naming the clones ("" = none). */
export function headClonesSection(clones: HeadClone[]): string {
  if (clones.length === 0) return '';
  const rows = clones.map((c) => `- \`${c.repo}\`：\`${c.dir}\`（${c.branch !== '' ? c.branch : 'HEAD'} @ ${c.commit.slice(0, 12)}）`);
  return '# 默认分支的只读副本\n\n' +
    '主机已把各仓库默认分支的最新提交克隆在本任务的 scratch 目录里。读代码、核对路径以它为准（工作区里的 clone 可能停在别的分支）。' +
    '副本只读：不在里面改文件、不提交；要跑原型时，从副本再克隆一份到 scratch 目录里去改。\n\n' + rows.join('\n') + '\n';
}
