// recover.ts — Go: internal/polyforge/runtime/recover.go (polyforge#286 dev.29 D1e): the recovery engine and the
// recovery lifecycle entry. Every relaunch kills the agent tree, commits the dirty capsule and starts a fresh
// driver derivation that continues from execution.json; a relaunch that makes no progress is one consecutive
// recovery failure, and after cfg.maxRecoveries of them the work item terminates blocked.

import type { runtime as seams } from '../../seams/index.ts';

type AgentHandle = seams.AgentHandle;

/** EventRecoveryParked (recover.go:721): a recovery that could not prove the old driver Run gone waits for it. */
export const EventRecoveryParked = 'recovery_parked';

/**
 * TerminateAgentHandle (recover.go:903): terminates h within boundMs and, when Terminate reports that the handle
 * outlived it, waits up to another boundMs for the handle's own done(). Rejects only when the handle is still
 * alive at the end (a caller that must not relaunch next to a live writer parks on it); null h settles at once.
 */
export async function terminateAgentHandle(h: AgentHandle | null, boundMs: number): Promise<void> {
  throw new Error('unimplemented: terminateAgentHandle');
}

/**
 * LifecycleCause (recover.go:995): a recovery cause that is a station restart, an operator attach or an operator
 * resume — a lifecycle event, exempt from the consecutive-failures ledger and from the step's booked wall.
 */
export function lifecycleCause(cause: string): boolean {
  throw new Error('unimplemented: lifecycleCause');
}
