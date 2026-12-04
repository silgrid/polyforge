// routes.ts — the job-control routes (polyforge#286 dev.29 E2). Go: internal/polyforge/daemon/routes.go
// submitRoute (:258), adoptRoute (:467), queuedSubmit (:531), resumePausedRoute (:559), parkedWIClose (:603),
// closeJob (:614), noJobClose (:661), terminalOf (:676), pauseRoute (:695) and wrapRoute (:699).
//
// Reach (every row here is a POST): the user face only — a step or task token is refused by the guard (DAEMON-403)
// before any of these handlers.

import type { RouteHandler } from '../routes/index.ts';
import type { JobsDeps } from './deps.ts';

/** Go reasonPaused: the pause close reason (protocol.FinishPaused). */
export const reasonPaused = 'paused';

/** Go closeResponse: a close's answer; outcome sealed | already_terminal | already_paused. */
export interface CloseResponse {
  work_item_id: string;
  slug?: string;
  outcome: string;
  status?: string;
  reason?: string;
}

/** Go resumeBlockedResponse: the POST /jobs/{wi}/claim {"resume": true} answer. */
export interface ResumeBlockedResponse {
  resumed: boolean;
  work_item_id: string;
  deferred?: boolean;
}

/** POST /jobs/{wi}/claim: `pf submit` (queued, then dispatched) and the claim half of `pf resume` of a blocked work item. */
export function claimRoute(deps: JobsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: claimRoute');
  };
}

/** POST /jobs/{wi}/adopt: stage an exported capsule chain for a queued registration ticket's next claim. */
export function adoptRoute(deps: JobsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: adoptRoute');
  };
}

/** POST /jobs/{wi}/resume-paused: the live-holder half of `pf resume` on a work item this Cell holds paused. */
export function resumePausedRoute(deps: JobsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: resumePausedRoute');
  };
}

/** POST /jobs/{wi}/pause: the operator pause close. */
export function pauseRoute(deps: JobsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: pauseRoute');
  };
}

/** POST /jobs/{wi}/wrap {"reason": "" | "wrap" | "fail"}: the wrap (or --fail) close. */
export function wrapRoute(deps: JobsDeps): RouteHandler {
  void deps;
  return async () => {
    throw new Error('unimplemented: wrapRoute');
  };
}
