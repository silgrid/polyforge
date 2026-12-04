// answer.ts — POST /jobs/{wi}/answer (polyforge#286 dev.29 E2). Go: internal/polyforge/daemon/answer.go: the
// owner's words to a work item's live step (the owner-message relay, RuntimeFacade.driverAnswerHandle →
// DriverAnswerFace.ownerMessage) and, for a parked one (blocked, or paused and retained), the park's
// classification (no `wake`) or its wake (`wake: <park>`: the line recorded, then the claim or the in-place resume).
//
// Reach: the user face only — a step token is refused by the guard with #122's wording ("a step agent must never
// answer a question"), a task token with the task wording (DAEMON-403), before this handler.

import { PfError } from '@polyforge/pf-core/errors';
import type { RouteHandler } from '../routes/index.ts';
import type { JobsDeps } from './deps.ts';

/** The parks a message wakes (protocol.OwnerMessageAck.park, the request's `wake`). */
export const ParkBlocked = 'blocked';
export const ParkPaused = 'paused';

/** The typed refusals of a wake (the error's extra `reason`). */
export const WakeRefusedCannotStart = 'WAKE_CANNOT_START';
export const WakeRefusedContract = 'WAKE_CANNOT_START_CONTRACT';
export const WakeRefusedParkChanged = 'WAKE_PARK_CHANGED';

/** Go dispositionWake: the ack's disposition of a message that woke a park. */
export const dispositionWake = 'wake';

/** Go pausedWithoutSession: the refusal of a message to a work item paused at aihub that this Cell holds no session of. */
export function pausedWithoutSession(wi: string): string {
  void wi;
  throw new Error('unimplemented: pausedWithoutSession');
}

/** Go writeTypedRefusal: an error whose extra carries the typed reason (the CORE-409 NOT_BLOCKED convention). */
export function typedRefusal(code: string, reason: string, detail: string): PfError {
  void code, reason, detail;
  throw new Error('unimplemented: typedRefusal');
}

/** POST /jobs/{wi}/answer. */
export function answerRoute(deps: JobsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: answerRoute');
  };
}
