import { existsSync, realpathSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { matchWorkspace } from '@polyforge/contract';
import { PfError, failure } from '@polyforge/kernel';
import { refused } from './errors.ts';
import { piWorkDir, readPiRecord } from './pi-background.ts';
import { isPathSegment, polyforgeDataRoot, stillRuns } from './pi-extensions/common.ts';
import {
  WorktreeRefused, plausibleWorktree, readWorktreeRecord, removeWorktree, worktreeChanges,
} from './pi-extensions/subagents/worktree.ts';
import type { WorktreeChanges, WorktreeInfo } from './pi-extensions/subagents/worktree.ts';

// The git worktree of an isolated Pi sub-agent (`Agent{isolation: "worktree"}`, pi-extensions/PROTOCOL.md §11): its
// state for the page, and the owner's removal of a kept one. The record is the extension's `agent.json`; the worktree it
// names is trusted only when it is one folder in `<workspace>/.polyforge-worktrees`, on a `polyforge/agent-…` branch
// of a repository inside that workspace, and git lists it among that repository's worktrees. The host writes no
// record: the state is read off the disk each time (a resume refuses a worktree that is gone).

export type PiWorktreeView = {
  agentId: string;
  path: string;
  branch: string;
  base: string;
  /** `active` while the agent runs in it, `kept` once it ended with the worktree still there, `removed` once it is gone. */
  state: 'active' | 'kept' | 'removed';
  changes?: WorktreeChanges;
};

type Roots = string | readonly string[];

function workspaceOf(roots: Roots, repo: string): string | undefined {
  const list = (typeof roots === 'string' ? [roots] : roots).flatMap(path => {
    try { return [{ path: realpathSync(path) }]; } catch { return []; }
  });
  const matched = matchWorkspace(list, repo);
  return matched && matched !== repo ? matched : undefined;
}

async function load(sessionId: string, agentId: string, roots: Roots) {
  const dir = await piWorkDir('subagents', sessionId, agentId);
  const data = await readPiRecord(join(dir, 'agent.json'));
  if (data?.agentId !== agentId || data.sessionId !== sessionId) throw failure(404, '找不到这个子 Agent。');
  const worktree = readWorktreeRecord(data.worktree);
  const root = worktree ? workspaceOf(roots, worktree.repo) : undefined;
  if (!worktree || !root || !plausibleWorktree(worktree, root)) throw failure(404, '这个子 Agent 没有隔离的 worktree。');
  const pid = data.childPid;
  // undefined: its process could not be read, so it may still be writing there.
  const running = data.status === 'running' && typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1 &&
    stillRuns(pid, data.childStart);
  const info: WorktreeInfo = { repo: worktree.repo, path: worktree.path, branch: worktree.branch, base: worktree.base, cwd: worktree.cwd };
  return { info, running };
}

async function view(agentId: string, info: WorktreeInfo, running: boolean): Promise<PiWorktreeView> {
  const base = { agentId, path: info.path, branch: info.branch, base: info.base };
  if (!existsSync(info.path)) return { ...base, state: 'removed' };
  let changes: WorktreeChanges | undefined;
  try { changes = await worktreeChanges(info); } catch { changes = undefined; }
  return { ...base, state: running ? 'active' : 'kept', ...(changes ? { changes } : {}) };
}

/** GET …/background/<agentId>/worktree: where the agent's worktree is and what it holds now. */
export async function piSubagentWorktree(sessionId: string, agentId: string, roots: Roots): Promise<PiWorktreeView> {
  const { info, running } = await load(sessionId, agentId, roots);
  return view(agentId, info, running !== false);
}

/**
 * POST …/background/<agentId>/worktree `{action: 'remove'}`: removes the kept worktree of an ended agent, uncommitted
 * changes included, and its branch when the branch holds no commit past its base (a branch with commits stays, so
 * nothing committed is lost). A worktree already gone answers its state. Refused (409) while the agent runs or when
 * nothing tells whether it does.
 */
export async function removePiSubagentWorktree(sessionId: string, agentId: string, roots: Roots):
  Promise<PiWorktreeView & { branchDeleted: boolean; branchCommits: number }> {
  const { info, running } = await load(sessionId, agentId, roots);
  if (running) throw refused(409, '子 Agent 还在运行，结束后才能移除它的 worktree。');
  if (running === undefined) throw refused(409, '读不出子 Agent 的进程状态，没有移除它的 worktree，请稍后再试。');
  let outcome: { branchDeleted: boolean; branchCommits: number };
  try {
    outcome = await removeWorktree(info);
  } catch (error) {
    if (error instanceof WorktreeRefused) throw refused(409, `没有移除 worktree：${error.message}`);
    throw error;
  }
  return { ...await view(agentId, info, false), ...outcome };
}

/**
 * GET /api/sessions/<id>/worktrees: the worktrees of the session's isolated sub-agents still on disk (kept, or active
 * while one runs), for the delete confirmation. Records that name no plausible worktree are left out, as are worktrees
 * already gone.
 */
export async function piSessionWorktrees(sessionId: string, roots: Roots): Promise<PiWorktreeView[]> {
  if (!isPathSegment(sessionId)) return [];
  let names: string[];
  try {
    const dir = join(polyforgeDataRoot(), 'subagents', sessionId);
    names = (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isDirectory() && isPathSegment(entry.name)).map(entry => entry.name);
  } catch { return []; }
  const views: PiWorktreeView[] = [];
  for (const agentId of names.sort()) {
    let found: Awaited<ReturnType<typeof load>>;
    try { found = await load(sessionId, agentId, roots); }
    catch (error) {
      if (error instanceof PfError && error.httpStatus === 404) continue;
      throw error;
    }
    const shown = await view(agentId, found.info, found.running !== false);
    if (shown.state !== 'removed') views.push(shown);
  }
  return views;
}
