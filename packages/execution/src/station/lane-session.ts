import type { CandidateHarness, WorkflowSessionView } from '@polyforge/contract';
import type { Sessions } from '@polyforge/session/host';
import { laneCopyDir, laneCopyExists, reconcileLanes, withLaneWrite, type LaneSessionPort } from '@polyforge/workflow/host';

const owner = { kind: 'user' } as const;

export function laneSessionPort(sessions: Sessions): LaneSessionPort {
  const bound = () => sessions.workflowBindings(owner);
  const sessionsOf = (id: string) => bound().filter(row => row.id === id).map(row => row.sessionId);
  return {
    busy: id => sessionsOf(id).some(sessionId => sessions.busy(sessionId) || sessions.childAtWork(sessionId)),
    async close(id) {
      for (const sessionId of sessionsOf(id)) await sessions.close(sessionId);
    },
    async archive(id) {
      for (const sessionId of sessionsOf(id)) await sessions.archiveWorkflowSession(owner, { sessionId });
    },
    list: () => bound().map(row => row.id),
  };
}

export function laneCopyCwd(custom: string, id: string): string | undefined {
  return laneCopyExists(custom, id) ? laneCopyDir(custom, id) : undefined;
}

export type LaneSessionEnsureResult = { success: boolean; sessionId: string; harness: CandidateHarness; cwd: string };
export async function ensureLaneSession(sessions: Sessions, custom: string, input: { id: string; harness?: CandidateHarness }): Promise<LaneSessionEnsureResult> {
  await withLaneWrite(custom, () => reconcileLanes(custom, laneSessionPort(sessions)));
  return await sessions.ensureWorkflowSession(owner, input);
}

export function listLaneSessions(sessions: Sessions, input: { id?: string; includeArchived?: boolean }): WorkflowSessionView[] {
  return sessions.workflowSessions(owner, {
    ...(input.id ? { id: input.id } : {}),
    includeArchived: input.includeArchived ?? true,
  });
}
