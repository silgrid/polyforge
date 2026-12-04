// @polyforge/pf-station/guard — the token guard in front of every route (polyforge#286 dev.29 E0; plan-arch §3).
// Go: internal/polyforge/daemon/routes.go refuseStepOrigin/taskOriginRefusal/stepOriginRefusal/
// answerFromStepProcess, profiles.go agentRefusal, cells.go guardHostWrites, lifecycle.go lifecycleRefusal — the
// process-tree identity (UDS peer credential) replaced by the per-dispatch token.
//
// identify: no Authorization header is the user face; a header that does not resolve to a live dispatch is
// DAEMON-403, never the user face. guardRefusal: a step token reads (GET/HEAD) and sends POST /step/call; a task
// token reads and sends POST /task/analysis-write; any other write, and any request for a user-only Host route, is
// refused with Go's wording — the caller named by its dispatch instead of its pid.

import type { TokenResolver } from '@polyforge/pf-engine/token';
import type { Identity, StationRoute } from '../routes/index.ts';

/** The one write a step token may send (Go stepCallPath). */
export const STEP_CALL_PATH = '/step/call';
/** The one write a task token may send (Go taskAnalysisWritePath). */
export const TASK_ANALYSIS_WRITE_PATH = '/task/analysis-write';

/**
 * The caller of one socket request. authorization: the Authorization header's values (absent = the user face);
 * profile: X-PF-Profile, used by the user face only (an agent's Cell is its token's). Throws a PfError DAEMON-403
 * when a header is present but does not resolve (malformed, unknown, revoked, repeated, empty).
 */
export function identify(
  method: string,
  path: string,
  authorization: string | readonly string[] | undefined,
  profile: string | undefined,
  tokens: TokenResolver,
): Identity {
  throw new Error('unimplemented: identify');
}

/**
 * The guard's refusal of one request before any handler ("" = it may proceed). path: the request's path, unescaped
 * (Go r.URL.Path); hostRoute: the Host row the request matched, null when it goes to the Cell's table.
 */
export function guardRefusal(method: string, path: string, identity: Identity, hostRoute: StationRoute | null): string {
  throw new Error('unimplemented: guardRefusal');
}

/** Go stepOriginRefusal (the answer route keeps #122's wording): a step identity's refusal, "" for any other caller. */
export function stepOriginRefusal(method: string, path: string, identity: Identity): string {
  throw new Error('unimplemented: stepOriginRefusal');
}

/** Go taskOriginRefusal: a task identity's refusal of a write other than POST /task/analysis-write, "" otherwise. */
export function taskOriginRefusal(method: string, path: string, identity: Identity): string {
  throw new Error('unimplemented: taskOriginRefusal');
}

/** Go agentRefusal: an agent's refusal on a route serving a human session only, "" for the user face. */
export function agentRefusal(method: string, path: string, identity: Identity): string {
  throw new Error('unimplemented: agentRefusal');
}
