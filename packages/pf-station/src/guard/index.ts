// @polyforge/pf-station/guard — the token guard in front of every route (polyforge#286 dev.29 E0; plan-arch §3).
// Go: internal/polyforge/daemon/routes.go refuseStepOrigin/taskOriginRefusal/stepOriginRefusal/
// answerFromStepProcess, profiles.go agentRefusal, cells.go guardHostWrites, lifecycle.go lifecycleRefusal — the
// process-tree identity (UDS peer credential) replaced by the per-dispatch token.
//
// identify: no Authorization header is the user face; a header that does not resolve to a live dispatch is
// DAEMON-403, never the user face. guardRefusal: a step token reads (GET/HEAD) and sends POST /step/call; a task
// token reads and sends POST /task/analysis-write; any other write, and any request for a user-only Host route, is
// refused with Go's wording — the caller named by its dispatch instead of its pid.

import type { Claims, TokenResolver } from '@polyforge/pf-engine/token';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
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
  const values = authorization === undefined ? [] : typeof authorization === 'string' ? [authorization] : authorization;
  if (values.length === 0) return { kind: 'user', profile: profile ?? '' };
  const claims = values.length === 1 ? tokens.resolve(values[0]) : null;
  if (claims === null) {
    throw new PfError(
      ERROR_CODES.ErrDaemonForbidden,
      `${method} ${path} refused: the request carries an Authorization header that names no live dispatch (malformed, unknown, or its dispatch has ended) — a request carrying a token is a step or task agent's and never falls back to the user face`,
    );
  }
  return { kind: claims.kind, claims };
}

/**
 * The guard's refusal of one request before any handler ("" = it may proceed). path: the request's path, unescaped
 * (Go r.URL.Path); hostRoute: the Host row the request matched, null when it goes to the Cell's table.
 */
export function guardRefusal(method: string, path: string, identity: Identity, hostRoute: StationRoute | null): string {
  if (identity.kind === 'user') return '';
  if (hostRoute !== null && hostRoute.userOnly) {
    // Go: guardHostWrites, lifecycleRefusal, profilesRoute and proxyRoute all answer agentRefusal
    const reason = agentRefusal(method, path, identity);
    return hostRoute.path === '/aihub/{path...}' ? reason + ' (agents hold no AIHub access)' : reason;
  }
  if (method === 'GET' || method === 'HEAD') return '';
  // Go refuseStepOrigin: the task check first (a task never earns the step's write), then the step's
  const task = taskOriginRefusal(method, path, identity);
  if (task !== '') return task;
  if (method === 'POST' && path === STEP_CALL_PATH) return '';
  return stepOriginRefusal(method, path, identity);
}

/** Go stepOriginRefusal (the answer route keeps #122's wording): a step identity's refusal, "" for any other caller. */
export function stepOriginRefusal(method: string, path: string, identity: Identity): string {
  if (identity.kind !== 'step') return '';
  if (path.startsWith('/jobs/') && path.endsWith('/answer')) {
    return `answer refused: ${stepCaller(identity.claims)} — a step agent must never answer a question; only a human session may (polyforge#122)`;
  }
  return `${method} ${path} refused: ${stepCaller(identity.claims)} — a step agent must never drive the daemon; only a human session may`;
}

/** Go taskOriginRefusal: a task identity's refusal of anything but POST /task/analysis-write (the guard asks for writes only), "" otherwise. */
export function taskOriginRefusal(method: string, path: string, identity: Identity): string {
  if (identity.kind !== 'task' || path === TASK_ANALYSIS_WRITE_PATH) return '';
  return `${method} ${path} refused: ${taskCaller(identity.claims)} — a task agent reads memories and watch snapshots only and never drives the daemon; its one write is POST ${TASK_ANALYSIS_WRITE_PATH}, which binds its own ticket; only a human session may`;
}

/** Go agentRefusal: an agent's refusal on a route serving a human session only, "" for the user face. */
export function agentRefusal(method: string, path: string, identity: Identity): string {
  if (identity.kind === 'user') return '';
  const who = identity.kind === 'step' ? stepCaller(identity.claims) : taskCaller(identity.claims);
  return `${method} ${path} refused: ${who} — this route serves a human session only`;
}

/** Go's "the caller (pid N) belongs to the step process tree of work item W", the pid replaced by the dispatch. */
function stepCaller(c: Readonly<Claims>): string {
  return `the caller (step ${c.step}, spawn ${c.spawnN}) belongs to the step process tree of work item ${c.wi}`;
}

/** Go's "the caller (pid N) belongs to the task process tree of T": a task token's claims.step is its task id. */
function taskCaller(c: Readonly<Claims>): string {
  return `the caller belongs to the task process tree of ${c.step}`;
}
