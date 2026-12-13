import { PfError } from '@polyforge/kernel';
import { ERROR_CODES, type Identity, type RoutePattern } from '@polyforge/contract/host';
import { OPS, decode, socketOperation } from '@polyforge/contract';
import type { Claims, TokenResolver } from './token/index.ts';
import { authorize } from './authorize.ts';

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

export function guardRefusal(method: string, path: string, identity: Identity, route: RoutePattern | null): string {
  const row = route ? socketOperation(route.method, route.path) : OPS.find(o => o.face === 'socket' &&
    (o.method === method || (o.method === 'GET' && method === 'HEAD')) && decode(o, path));
  if (row && authorize(identity, row)) return '';
  if (identity.kind === 'user') {
    if (!row) return '';
    if (row.path === STEP_CALL_PATH) return `${path}: serves step agents only (the caller is no step process of this daemon)`;
    if (row.path === TASK_ANALYSIS_WRITE_PATH) return 'POST /task/analysis-write serves task agents only — the caller is no task process of this daemon';
    if (row.path === '/task/work-items') return 'GET /task/work-items serves task agents only (the caller is no task process of this daemon)';
    return `${path}: serves task agents only (the caller is no task process of this daemon)`;
  }
  if (!row && (method === 'GET' || method === 'HEAD')) return '';
  if (route?.scope === 'host' || (method === 'GET' && path.startsWith('/lane-analysis'))) {
    const reason = agentRefusal(method, path, identity);
    return row?.path === '/aihub/{path...}' ? reason + ' (agents hold no AIHub access)' : reason;
  }
  if ((method === 'GET' || method === 'HEAD') && path.startsWith('/ops/envs')) {
    return `${method} ${path} refused: an agent neither reads nor drives this host's environments; only a human session may`;
  }
  if (row?.path.startsWith('/task/memories/')) return `${path}: serves task agents only (the caller is no task process of this daemon)`;
  if (row?.path === '/task/work-items') return 'GET /task/work-items serves task agents only (the caller is no task process of this daemon)';
  return taskOriginRefusal(method, path, identity) || stepOriginRefusal(method, path, identity) || agentRefusal(method, path, identity);
}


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
  if (identity.kind === 'butler') return `${method} ${path} refused: this route does not serve a project butler`;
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
