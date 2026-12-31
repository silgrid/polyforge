import type { Harness, Session, Workspace } from '@polyforge/contract';
import { readableTitle } from '../pane-picker.ts';

export type WaitingSessionSummary = {
  id: string;
  title: string;
  harness: Harness;
  at?: number;
  project?: string;
};

export function sessionProjectKey(row: Session, workspaces: readonly Workspace[]): string | undefined {
  if (row.agent?.id === 'liaison') return undefined;
  if (row.agent?.project) return row.agent.project;
  if (row.run) return `${row.run.hub}/${row.run.project}`;
  const workspace = row.workspace
    ? workspaces.find(item => item.path === row.workspace)
    : workspaces.find(item => row.cwd === item.path || row.cwd.startsWith(`${item.path}/`));
  if (!workspace) return undefined;
  const bound = workspace.bindings.flatMap(binding =>
    binding.projects.map(project => `${binding.profile}/${project}`));
  return bound.length === 1 ? bound[0] : undefined;
}

export function isLiveAgentSession(row: Session, activeIds: ReadonlySet<string>): boolean {
  if (!row.agent && !row.startedBy) return false;
  if (row.fromStep || row.run || row.kind === 'workflow') return false;
  return activeIds.has(row.id);
}

export function countLiveAgentSessions(
  sessions: readonly Session[],
  running: readonly string[],
  awaiting: readonly string[],
): number {
  const active = new Set([...running, ...awaiting]);
  return sessions.filter(row => isLiveAgentSession(row, active)).length;
}

export function waitingDashboardSessions(
  sessions: readonly Session[],
  awaiting: readonly string[],
  workspaces: readonly Workspace[],
): WaitingSessionSummary[] {
  const waiting = new Set(awaiting);
  return sessions
    .filter(row => waiting.has(row.id) && row.harness !== 'unknown')
    .map(row => ({
      id: row.id,
      title: readableTitle(row.title),
      harness: row.harness as Harness,
      at: row.lastMessageAt,
      project: sessionProjectKey(row, workspaces),
    }));
}
