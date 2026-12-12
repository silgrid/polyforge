// analysis_components.ts — the component division the pre-filing analysis runs on (polyforge#286 dev.29 E7; Go:
// internal/polyforge/daemon/analysis_components.go, polyforge#89 AC3). The station — the one side that knows the
// lane's shared scripts (its workflows dir) and the mapped clones — runs the workflow's components.py over the
// ticket's repositories (its frozen repo_inventory, else the project's every repository: the claim's own list) and
// attaches the tool's line report to the analysis prompt between the template and the ticket. Failure is never a
// refusal: a missing clone, an unusable tool, a failing run or a timeout answers one fallback line and the dispatch
// proceeds. The tool runs inside the dispatch walk, so it is bounded and its whole process group is killed at the
// deadline (polyforge#72's lesson: nothing unbounded runs at dispatch time).

import { spawn } from 'node:child_process';
import { lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { api } from '../../../contract/index.ts';
import { repoCloneDir } from '../../../workspace/src/index.ts';
import type { AnalysisFace } from './face.ts';

/** Go analysisComponentsTimeout: one components.py run's bound (AnalysisPorts.componentsTimeoutMs overrides it). */
export const analysisComponentsTimeoutMs = 10_000;

/** Go analysisComponentsKillDelay: after the deadline's kill, how long the run's pipes may still drain. */
export const analysisComponentsKillDelayMs = 1_000;

/** Go workspace.IsRepoClone, on fs/promises: dir/.git exists as a directory or a regular file (a worktree's). */
export async function isRepoCloneAsync(dir: string): Promise<boolean> {
  try {
    const fi = await lstat(join(dir, '.git'));
    return fi.isDirectory() || fi.isFile();
  } catch {
    return false;
  }
}

/**
 * Go analysisComponentsSection: the prompt section carrying the ticket repositories' component division — the tool's
 * report under a one-line intro, or for every repository it could not be computed for one fallback line naming why;
 * "" when the ticket names no repository at all. Never fails, never blocks the dispatch.
 */
export async function analysisComponentsSection(face: AnalysisFace, item: api.WorkItem, ws: string): Promise<string> {
  const names = (await face.ports.claimRepoNames(item.id, item.project)) ?? [];
  if (names.length === 0) return '';
  const clones: string[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const dir = repoCloneDir(ws, name);
    if (await isRepoCloneAsync(dir)) clones.push(dir);
    else missing.push(name);
  }
  let b = '';
  if (missing.length > 0) b += `组件划分：仓库 ${missing.join('、')} 在工作区没有 clone——组件数按顶层目录的模块数。\n`;
  if (clones.length === 0) return b;
  const tool = join(face.ports.workflowsDir, '_shared', 'scripts', 'components.py');
  try {
    await stat(tool);
  } catch {
    return b + '组件划分未附带（工具不可用）——组件数按顶层目录的模块数。\n';
  }
  const argv = ['python3', tool];
  for (const clone of clones) argv.push('--repo', clone);
  const out = await runAnalysisTool(face.ports.componentsTimeoutMs ?? analysisComponentsTimeoutMs, ws, argv);
  if (out.failure !== '') return b + `组件划分未附带（${out.failure === 'timeout' ? '工具超时' : '工具失败'}）——组件数按顶层目录的模块数。\n`;
  const report = out.stdout.replace(/^\n+|\n+$/g, '');
  if (report === '') return b + '组件划分未附带（工具无输出）——组件数按顶层目录的模块数。\n';
  return b + '各仓库组件划分（工具对本票各仓库的输出，第 1 项的组件数按它数；其中的阈值行不再使用）：\n\n' + report + '\n';
}

/** One bounded tool run: its stdout, and why it failed ('' = it exited 0; 'timeout' = killed at the deadline). */
export interface ToolRun {
  stdout: string;
  failure: '' | 'timeout' | 'failed';
}

/**
 * Go runAnalysisTool: argv in dir with stdin closed and stderr dropped, in its own process group, bounded at
 * timeoutMs — the whole group is SIGKILLed at the deadline (the doctor's runBounded shape).
 */
export function runAnalysisTool(timeoutMs: number, dir: string, argv: readonly string[]): Promise<ToolRun> {
  return new Promise<ToolRun>((resolve) => {
    let settled = false;
    let timedOut = false;
    const chunks: Buffer[] = [];
    const done = (failure: ToolRun['failure']): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(drain);
      resolve({ stdout: Buffer.concat(chunks).toString('utf8'), failure });
    };
    let drain: NodeJS.Timeout | undefined;
    const child = spawn(argv[0]!, argv.slice(1), { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.on('error', () => done('failed'));
    child.on('close', (code) => done(timedOut ? 'timeout' : code === 0 ? '' : 'failed'));
    const deadline = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // the group is gone already
      }
      drain = setTimeout(() => done('timeout'), analysisComponentsKillDelayMs);
    }, timeoutMs);
  });
}
