import type { CandidateHarness, WorkflowSessionKey, WorkflowSessionView } from '@polyforge/contract';
import type { Sessions } from '@polyforge/session/service';
import { laneCopyExists, reconcileLanes, withLaneWrite, type LaneSessionPort } from '@polyforge/workflow';

const owner = { kind: 'user' } as const;

/** The workflow service's session port, keyed by workflow copy id and backed by the session service. */
export function laneSessionPort(sessions: Sessions): LaneSessionPort {
  const bound = () => sessions.workflowBindings(owner);
  const sessionsOf = (id: string) => bound().filter(row => row.id === id).map(row => row.sessionId);
  return {
    busy: id => sessionsOf(id).some(sessionId => sessions.busy(sessionId)),
    async close(id) {
      for (const sessionId of sessionsOf(id)) await sessions.close(sessionId);
    },
    async archive(id) {
      for (const sessionId of sessionsOf(id)) await sessions.archiveWorkflowSession(owner, { sessionId });
    },
    list: () => bound().map(row => row.id),
  };
}

/** Whether a workflow copy is still bound to a session; the session ensure rechecks it after waiting for a harness. */
export function laneCopyBinding(custom: string, key: WorkflowSessionKey): boolean {
  return laneCopyExists(custom, key.id);
}

export type LaneSessionEnsureResult = { success: boolean; sessionId: string; harness: CandidateHarness; cwd: string };
/** Reconcile the custom lanes inside their write turn, then open or continue the session of an edit copy. */
export async function ensureLaneSession(sessions: Sessions, custom: string, input: { id: string; harness: CandidateHarness }): Promise<LaneSessionEnsureResult> {
  await withLaneWrite(custom, () => reconcileLanes(custom, laneSessionPort(sessions)));
  return await sessions.ensureWorkflowSession(owner, { id: input.id, harness: input.harness });
}

/** The host-only hidden list of workflow sessions, archived rows included. */
export function listLaneSessions(sessions: Sessions, input: { id?: string; includeArchived?: boolean }): WorkflowSessionView[] {
  return sessions.workflowSessions(owner, {
    ...(input.id ? { id: input.id } : {}),
    includeArchived: input.includeArchived ?? true,
  });
}
