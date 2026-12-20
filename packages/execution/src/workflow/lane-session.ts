import type { CandidateHarness, WorkflowSessionKey, WorkflowSessionView } from '@polyforge/contract';
import type { Sessions } from '@polyforge/session/service';
import { laneCopyExists, reconcileWorkspace, withWorkspaceWrite, type LaneSessionPort } from '@polyforge/workflow';

const owner = { kind: 'user' } as const;

/** The workflow service's session port for one workspace, keyed by workflow copy id and backed by the session service. */
export function laneSessionPort(sessions: Sessions, workspace: string): LaneSessionPort {
  const bound = () => sessions.workflowBindings(owner, { workspace });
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
export function laneCopyBinding(key: WorkflowSessionKey): boolean {
  return laneCopyExists(key.workspace, key.id);
}

export type LaneSessionEnsureResult = { success: boolean; sessionId: string; harness: CandidateHarness; cwd: string };
/** Reconcile one workspace inside its write turn, then open or continue the session of its edit copy. */
export async function ensureLaneSession(sessions: Sessions, input: { workspace: string; id: string; harness: CandidateHarness }): Promise<LaneSessionEnsureResult> {
  await withWorkspaceWrite(input.workspace, () => reconcileWorkspace(input.workspace, laneSessionPort(sessions, input.workspace)));
  return await sessions.ensureWorkflowSession(owner, { workspace: input.workspace, id: input.id, harness: input.harness });
}

/** The host-only hidden list of a workspace's workflow sessions, archived rows included. */
export function listLaneSessions(sessions: Sessions, input: { workspace: string; id?: string; includeArchived?: boolean }): WorkflowSessionView[] {
  return sessions.workflowSessions(owner, {
    workspace: input.workspace, ...(input.id ? { id: input.id } : {}),
    includeArchived: input.includeArchived ?? true,
  });
}
