import { socketOperation } from '@polyforge/contract';
import { ERROR_CODES, answerError, answerErrorOf, type EngineRequest, type EngineResponse, type Hub,
  type HubResolver, type Identity, type RoutePattern, type RouteRequest, type RouteHandler, type Scope, DEFAULT_PROFILE } from '@polyforge/contract/host';
import { guardRefusal } from './socket.ts';
import { compile, match, parseTarget, type Pattern, type Target } from './match.ts';

export interface StationRoute extends RoutePattern {
  readonly userOnly: boolean;
}

/** A row and its handler, as the tables hold them. */
interface Served {
  readonly route: StationRoute;
  readonly handler: RouteHandler;
}

/** The most body the socket face buffers (Go's largest LimitReader: the /aihub proxy's 32 MiB); the rest is dropped. */
export const MAX_BODY_BYTES = 32 << 20;

/** The router's construction. */
export interface RouterOptions {
  hubs: HubResolver;
}

/** The station's route tables (the Host's, the Cells') and dispatcher. */
export class Router {
  readonly #hubs: HubResolver;
  readonly #host: Pattern<Served>[] = [];
  readonly #hub: Pattern<Served>[] = [];

  constructor(opts: RouterOptions) {
    this.#hubs = opts.hubs;
  }

  /** Serves handler at the row (method, path, scope). Throws when the row already has one. */
  registerRoute(method: string, path: string, scope: Scope, handler: RouteHandler): void {
    const table = scope === 'host' ? this.#host : this.#hub;
    if (table.some((p) => p.method === method && p.row.route.path === path)) throw new Error(`registerRoute: ${scope} ${patternOf(method, path)} already has a handler`);
    const op = socketOperation(method, path);
    const route = { scope, method, path, userOnly: scope === 'host' && op.allow.length === 1 && op.allow[0] === 'user' };
    table.push(compile({ route, handler }, method, path));
  }

  /**
   * Serves one request for identity: the scope guard (an agent's refusal, DAEMON-403), then the Host table, else
   * the identity's Cell (CellResolver) and its table; 404, or 405 with the methods either table serves the path for,
   * as Go's ServeMux. Every outcome is an answer; it rejects only when req.signal aborted.
   */
  async dispatch(req: EngineRequest, identity: Identity): Promise<EngineResponse> {
    const signal = req.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    const target = parseTarget(req.path);
    if (target === null) return BAD_REQUEST;
    const host = match(this.#host, req.method, target.segments);
    const cell = match(this.#hub, req.method, target.segments);
    const refusal = guardRefusal(req.method, target.decoded, identity, host.row?.route ?? cell.row?.route ?? null);
    if (refusal !== '') return answerError(ERROR_CODES.ErrDaemonForbidden, refusal);
    let body = req.body ?? EMPTY;
    if (body.length > MAX_BODY_BYTES) body = body.subarray(0, MAX_BODY_BYTES);
    const ex: Exchange = { method: req.method, target, headers: handlerHeaders(req.headers), body, identity, signal };
    const work = host.row !== null ? this.#run(host.row, host.params, null, ex) : this.#serveCell(ex, host.allow, cell);
    const res = await raceAbort(work, signal);
    return req.method === 'HEAD' ? { ...res, body: EMPTY } : res;
  }

  /** The rows served, the Host's first, each table in registration order. */
  routes(): StationRoute[] {
    return [...this.#host, ...this.#hub].map((p) => p.row.route);
  }

  /** Go Host.forward then the Cell's mux: the identity's Cell, then its table; hostAllow: the Host rows' methods for the path. */
  async #serveCell(ex: Exchange, hostAllow: readonly string[], m: ReturnType<typeof match<Served>>): Promise<EngineResponse> {
    const named = ex.identity.kind === 'user' ? ex.identity.profile : ex.identity.claims.cell;
    let hub: Hub;
    try {
      hub = this.#hubs.resolve(named === '' ? DEFAULT_PROFILE : named);
    } catch (e) {
      return answerErrorOf(e);
    }
    if (m.row !== null) return this.#run(m.row, m.params, hub, ex);
    const allow = [...new Set([...hostAllow, ...m.allow])].sort();
    if (allow.length > 0) return methodNotAllowed(allow);
    return NOT_FOUND;
  }

  async #run(row: Served, params: Record<string, string>, hub: Hub | null, ex: Exchange): Promise<EngineResponse> {
    const req: RouteRequest = {
      method: ex.method,
      path: ex.target.escaped,
      rawQuery: ex.target.rawQuery,
      params: Object.freeze(params),
      headers: ex.headers,
      body: ex.body,
      identity: ex.identity,
      hub,
      signal: ex.signal,
    };
    try {
      return normalize(await row.handler(req));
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
