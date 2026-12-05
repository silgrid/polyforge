// @polyforge/pf-station/routes — the station's route table and its in-process dispatch (polyforge#286 dev.29 E0,
// TS-SPLIT F14). Go: internal/polyforge/daemon/routes.go (routes, handler, writeJSON/writeErr/writeErrOf) and
// cells.go (Host.handler, route/routeTo, forward).
//
// Two layers, as in Go: the Host's own table, whose catch-all "/" forwards to the routed Cell's table. The rows are
// conformance/tables/uds-routes.json (dev.28) minus CUT_ROUTES; a lane attaches its handler to a row with
// registerRoute(method, path, scope, handler) — nothing outside the table can be registered. A row without a
// handler answers 501 (a transitional state T checks is gone). dispatch(req, identity) is the station's
// EngineTransport (C0 F5): the socket face calls it after the token guard established the caller, and the
// workstation service (F1) calls it in-process with the user identity. The Cell comes from the identity (the
// X-PF-Profile of the user face, the token's claims of an agent), never from a request header.

import type { EngineRequest, EngineResponse, EngineTransport } from '@polyforge/pf-cli/kernel';
import type { Claims } from '@polyforge/pf-engine/token';
import { ERROR_CODES, UDS_ROUTES, envelopeLine } from '@polyforge/pf-core/contract';
import { PfError, asPfError } from '@polyforge/pf-core/errors';
import { guardRefusal } from '../guard/index.ts';
import { compile, match, parseTarget, type Pattern, type Target } from './match.ts';

/** The layer a route is served at: the Host's own table, or the routed Cell's (reached through the Host's "/" forward). */
export type Scope = 'host' | 'cell';

/** The human session: no Authorization header (the socket is 0600) or an in-process call of the workstation service. */
export interface UserIdentity {
  readonly kind: 'user';
  /** the Cell the request names (X-PF-Profile); "" = none, i.e. the default Cell */
  readonly profile: string;
}

/** A step process (pfst_ token) or a one-shot task agent (pftk_ token): its Cell is claims.cell, whatever the request names. */
export interface AgentIdentity {
  /** = claims.kind */
  readonly kind: 'step' | 'task';
  readonly claims: Readonly<Claims>;
}

/** Who calls, as the guard established it. */
export type Identity = UserIdentity | AgentIdentity;

/** Go cellcfg.DefaultProfile: the Cell a request naming none is served by. */
export const DEFAULT_PROFILE = 'default';

/**
 * A serving Cell. Its fields belong to the assembly (E5/E6), which adds them by declaration merging:
 * `declare module '@polyforge/pf-station/routes' { interface Cell { … } }`.
 */
export interface Cell {
  readonly profile: string;
}

/** The Host's Cell registry, as the dispatcher needs it (E5 implements; Go Host.routeTo). */
export interface CellResolver {
  /**
   * The serving Cell of a profile (DEFAULT_PROFILE for the default Cell). Throws a PfError — DAEMON-404 for an
   * unknown profile or a Cell with no live runtime, with Go's details — never answers another Cell.
   */
  resolve(profile: string): Cell;
}

/** One request as a handler sees it. */
export interface RouteRequest {
  /** as sent, upper-case; a GET route also serves HEAD (the socket face drops the body) */
  readonly method: string;
  /** the escaped path, no query (Go r.URL.EscapedPath(): the /aihub proxy forwards it byte for byte) */
  readonly path: string;
  /** the query without "?" (Go r.URL.RawQuery) */
  readonly rawQuery: string;
  /** the pattern's wildcards, each unescaped (Go r.PathValue): {wi}, {id}, {profile}, {path...} */
  readonly params: Readonly<Record<string, string>>;
  /** lower-case names; never authorization or x-pf-profile (the identity carries what they meant) */
  readonly headers: Readonly<Record<string, string>>;
  /** the whole body (empty = none), at most MAX_BODY_BYTES: a handler bounds its own read below that, as Go's LimitReader */
  readonly body: Uint8Array;
  readonly identity: Identity;
  /** cell scope: the routed Cell; host scope: null */
  readonly cell: Cell | null;
  /** aborts when the caller is gone or the station stops */
  readonly signal: AbortSignal;
  /** host scope: serve this same request with the routed Cell's own table (Go Host.forward); cell scope: rejects */
  forward(): Promise<EngineResponse>;
}

/** A route's handler. A thrown PfError answers its envelope; any other throw answers DAEMON-500 (Go writeErrOf). */
export type RouteHandler = (req: RouteRequest) => Promise<EngineResponse>;

/** One row of the station's table (a dev.28 mux registration the TS station keeps). */
export interface StationRoute {
  readonly scope: Scope;
  /** "" = every method (the /aihub proxy) */
  readonly method: string;
  /** the pattern's path, e.g. /jobs/{wi}/answer */
  readonly path: string;
  /** the Go handler (uds-routes.json) */
  readonly handler: string;
  /** the Go registration, file:line */
  readonly site: string;
  /**
   * A Host route a step or task agent never reaches, read or write (Go: agentRefusal on GET /profiles and the
   * /aihub proxy, lifecycleRefusal, guardHostWrites): the guard refuses an agent DAEMON-403 before the handler.
   */
  readonly userOnly: boolean;
}

/** A dev.28 registration the TS station does not keep, and why (cut-list / TS-SPLIT §9.1 / BRIEF R2). */
export interface CutRoute {
  readonly scope: Scope;
  readonly method: string;
  readonly path: string;
  readonly reason: string;
}

/** The dev.28 rows dev.29 deletes: a request for one meets the router's 404, as any unknown route. */
export const CUT_ROUTES: readonly CutRoute[] = [
  { scope: 'host', method: 'GET', path: '/ops/unclassified', reason: 'cut-list Y2 (deferred: unclassified error list)' },
  { scope: 'host', method: 'POST', path: '/ops/restart', reason: 'cut-list D9 (v0.2 component restart, exit 75)' },
  { scope: 'host', method: 'POST', path: '/shutdown', reason: 'BRIEF R2 (no caller once pf ops shutdown is gone)' },
  { scope: 'host', method: 'GET', path: '/decisions', reason: 'cut-list D1 (decision stream)' },
  { scope: 'host', method: 'POST', path: '/decisions/dismiss', reason: 'cut-list D1 (decision stream)' },
  { scope: 'host', method: 'PATCH', path: '/profiles/{profile}', reason: 'TS-SPLIT §9.1 R-1 (no consumer)' },
  { scope: 'host', method: 'DELETE', path: '/profiles/{profile}', reason: 'TS-SPLIT §9.1 R-3 (only the deleted cell remove)' },
  { scope: 'host', method: 'POST', path: '/profiles/{profile}/cleanup', reason: 'cut-list Y4 (deferred: cell cleanup)' },
  { scope: 'cell', method: 'GET', path: '/profiles', reason: 'TS-SPLIT §9.1 R-2 (the Host answers it)' },
  { scope: 'cell', method: 'GET', path: '/models', reason: 'cut-list Y1 (deferred: ops models)' },
  { scope: 'cell', method: 'POST', path: '/shutdown', reason: 'BRIEF R2 (no caller once pf ops shutdown is gone)' },
  { scope: 'cell', method: 'POST', path: '/machine/role', reason: 'cut-list D3 (ops role)' },
  { scope: 'cell', method: 'POST', path: '/messages/{id}/analyze', reason: 'cut-list D2 (msg analyze)' },
  { scope: 'cell', method: 'POST', path: '/messages/{id}/prompt', reason: 'cut-list D2 (msg prompt)' },
  { scope: 'cell', method: 'GET', path: '/decisions', reason: 'cut-list D1 (decision stream)' },
  { scope: 'cell', method: 'POST', path: '/decisions/dismiss', reason: 'cut-list D1 (decision stream)' },
  { scope: 'cell', method: 'POST', path: '/task/spawn', reason: 'cut-list D10 (task spawn)' },
];

/** The station's rows: uds-routes.json minus CUT_ROUTES, minus the Host's "/" (the dispatcher's own forward). */
export const STATION_ROUTES: readonly StationRoute[] = Object.freeze(
  UDS_ROUTES.filter(
    (r) => !(r.layer === 'host' && r.path === '/') && !CUT_ROUTES.some((c) => c.scope === r.layer && c.method === r.method && c.path === r.path),
  ).map(
    (r): StationRoute =>
      Object.freeze({
        scope: r.layer,
        method: r.method,
        path: r.path,
        handler: r.handler,
        site: r.site,
        // Go: of the Host's own routes only GET /status serves an agent; the rest refuse it (agentRefusal)
        userOnly: r.layer === 'host' && !(r.method === 'GET' && r.path === '/status'),
      }),
  ),
);

/** The most body the socket face buffers (Go's largest LimitReader: the /aihub proxy's 32 MiB); the rest is dropped. */
export const MAX_BODY_BYTES = 32 << 20;

/** The router's construction. */
export interface RouterOptions {
  cells: CellResolver;
}

/** The station's route table and dispatcher. */
export class Router {
  readonly #cells: CellResolver;
  readonly #handlers = new Map<StationRoute, RouteHandler>();
  readonly #host: Pattern<StationRoute>[];
  readonly #cell: Pattern<StationRoute>[];

  constructor(opts: RouterOptions) {
    this.#cells = opts.cells;
    this.#host = STATION_ROUTES.filter((r) => r.scope === 'host').map((r) => compile(r, r.method, r.path));
    this.#cell = STATION_ROUTES.filter((r) => r.scope === 'cell').map((r) => compile(r, r.method, r.path));
  }

  /**
   * Attaches handler to the row (method, path, scope) of STATION_ROUTES. Throws for a row the table does not have
   * (unknown or cut) and for a row that already has a handler.
   */
  registerRoute(method: string, path: string, scope: Scope, handler: RouteHandler): void {
    const row = STATION_ROUTES.find((r) => r.scope === scope && r.method === method && r.path === path);
    if (row === undefined) throw new Error(`registerRoute: ${scope} ${patternOf(method, path)} is not a row of the station's table (conformance/tables/uds-routes.json minus CUT_ROUTES)`);
    if (this.#handlers.has(row)) throw new Error(`registerRoute: ${scope} ${patternOf(method, path)} already has a handler`);
    this.#handlers.set(row, handler);
  }

  /**
   * Serves one request for identity: the scope guard (an agent's refusal, DAEMON-403), then the Host table, else
   * the identity's Cell (CellResolver) and its table; 404/405 as Go's ServeMux, 501 for a row without a handler.
   * Every outcome is an answer; it rejects only when req.signal aborted.
   */
  async dispatch(req: EngineRequest, identity: Identity): Promise<EngineResponse> {
    const signal = req.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    const target = parseTarget(req.path);
    if (target === null) return BAD_REQUEST;
    const host = match(this.#host, req.method, target.segments);
    const refusal = guardRefusal(req.method, target.decoded, identity, host.row);
    if (refusal !== '') return answerError(ERROR_CODES.ErrDaemonForbidden, refusal);
    let body = req.body ?? EMPTY;
    if (body.length > MAX_BODY_BYTES) body = body.subarray(0, MAX_BODY_BYTES);
    const ex: Exchange = { method: req.method, target, headers: handlerHeaders(req.headers), body, identity, signal };
    const work = host.row !== null ? this.#run(host.row, host.params, null, ex) : this.#serveCell(ex);
    const res = await raceAbort(work, signal);
    return req.method === 'HEAD' ? { ...res, body: EMPTY } : res;
  }

  /** The EngineTransport of one caller (F1: the workstation service's in-process calls, identity = the user). */
  transport(identity: Identity): EngineTransport {
    return { request: (req) => this.dispatch(req, identity) };
  }

  /** The rows still without a handler (T: none may remain). */
  unregistered(): StationRoute[] {
    return STATION_ROUTES.filter((r) => !this.#handlers.has(r));
  }

  /** Go Host.forward then the Cell's mux: the identity's Cell, then its table. */
  async #serveCell(ex: Exchange): Promise<EngineResponse> {
    const named = ex.identity.kind === 'user' ? ex.identity.profile : ex.identity.claims.cell;
    let cell: Cell;
    try {
      cell = this.#cells.resolve(named === '' ? DEFAULT_PROFILE : named);
    } catch (e) {
      return answerErrorOf(e);
    }
    // the Cell's own guard (Go refuseStepOrigin inside d.handler()): a no-op after the Host's, kept for forward()
    const refusal = guardRefusal(ex.method, ex.target.decoded, ex.identity, null);
    if (refusal !== '') return answerError(ERROR_CODES.ErrDaemonForbidden, refusal);
    const m = match(this.#cell, ex.method, ex.target.segments);
    if (m.row !== null) return this.#run(m.row, m.params, cell, ex);
    if (m.allow.length > 0) return methodNotAllowed(m.allow);
    return NOT_FOUND;
  }

  async #run(row: StationRoute, params: Record<string, string>, cell: Cell | null, ex: Exchange): Promise<EngineResponse> {
    const handler = this.#handlers.get(row);
    if (handler === undefined) return plain(501, `${patternOf(row.method, row.path)}: this route has no handler in this build of the TS station yet\n`);
    const req: RouteRequest = {
      method: ex.method,
      path: ex.target.escaped,
      rawQuery: ex.target.rawQuery,
      params: Object.freeze(params),
      headers: ex.headers,
      body: ex.body,
      identity: ex.identity,
      cell,
      signal: ex.signal,
      forward: () => (cell === null ? this.#serveCell(ex) : Promise.reject(new Error(`forward serves a Host route only (${patternOf(row.method, row.path)} is a Cell route)`))),
    };
    try {
      return normalize(await handler(req));
    } catch (e) {
      if (ex.signal.aborted) throw ex.signal.reason;
      return answerErrorOf(e);
    }
  }
}

/** One request on its way through the tables. */
interface Exchange {
  method: string;
  target: Target;
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
  identity: Identity;
  signal: AbortSignal;
}

const EMPTY = new Uint8Array(0);

/** Go's pattern string: "METHOD /path", or the path alone for every method. */
function patternOf(method: string, path: string): string {
  return method === '' ? path : `${method} ${path}`;
}

/** The headers a handler sees: lower-case names, without what the identity already carries. */
function handlerHeaders(h: Readonly<Record<string, string>> | undefined): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h ?? {})) {
    const lk = k.toLowerCase();
    if (lk === 'authorization' || lk === 'x-pf-profile') continue;
    out[lk] = v;
  }
  return Object.freeze(out);
}

function normalize(res: EngineResponse): EngineResponse {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(res.headers ?? {})) headers[k.toLowerCase()] = v;
  return { status: res.status, headers, body: res.body ?? EMPTY };
}

/** work, or the signal's reason as soon as it aborts. */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** Go http.Error: text/plain, nosniff. */
function plain(status: number, text: string, extra: Record<string, string> = {}): EngineResponse {
  return { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', ...extra }, body: Buffer.from(text) };
}

/** Go http.NotFound. */
const NOT_FOUND = Object.freeze(plain(404, '404 page not found\n'));
/** Go's server on a request target it cannot parse. */
const BAD_REQUEST: EngineResponse = Object.freeze({ status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: Buffer.from('400 Bad Request') });

/** Go ServeMux's 405: the path is served, the method is not. */
function methodNotAllowed(allow: readonly string[]): EngineResponse {
  return plain(405, 'Method Not Allowed\n', { allow: allow.join(', ') });
}

/** Go writeJSON: status, Content-Type application/json, json (a gojson marshal output) plus json.Encoder's "\n". */
export function answerJSON(status: number, json: string): EngineResponse {
  return { status, headers: { 'content-type': 'application/json' }, body: Buffer.from(json + '\n') };
}

/** Go writeErr: the api.Error envelope {code, detail} at the code's HTTP status. */
export function answerError(code: string, detail: string): EngineResponse {
  return envelope(new PfError(code, detail));
}

/** Go writeErrOf: a PfError (anywhere down the cause chain) verbatim, anything else DAEMON-500 with its message. */
export function answerErrorOf(err: unknown): EngineResponse {
  const pe = asPfError(err);
  if (pe !== null) return envelope(pe);
  return answerError(ERROR_CODES.ErrDaemonInternal, err instanceof Error ? err.message : String(err));
}

function envelope(e: PfError): EngineResponse {
  return { status: e.httpStatus, headers: { 'content-type': 'application/json' }, body: Buffer.from(envelopeLine(e.toAPIError())) };
}
