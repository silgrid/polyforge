import { socketOperation } from '@polyforge/contract';
import { ERROR_CODES, answerError, answerErrorOf, type EngineRequest, type EngineResponse, type Hub,
  type HubResolver, type Identity, type RoutePattern, type RouteRequest, type RouteHandler, type Scope, DEFAULT_PROFILE } from '@polyforge/contract/host';
import { guardRefusal } from './socket.ts';
import { compile, match, parseTarget, type Pattern, type Target } from './match.ts';

export interface StationRoute extends RoutePattern {
  readonly userOnly: boolean;
}

interface Served {
  readonly route: StationRoute;
  readonly handler: RouteHandler;
}

/** The most body buffered; the rest is dropped. The /aihub proxy needs it this large. */
export const MAX_BODY_BYTES = 32 << 20;

export interface RouterOptions {
  hubs: HubResolver;
}

export class Router {
  readonly #hubs: HubResolver;
  readonly #host: Pattern<Served>[] = [];
  readonly #hub: Pattern<Served>[] = [];

  constructor(opts: RouterOptions) {
    this.#hubs = opts.hubs;
  }

  /** Throws when the row already has a handler. */
  registerRoute(method: string, path: string, scope: Scope, handler: RouteHandler): void {
    const table = scope === 'host' ? this.#host : this.#hub;
    if (table.some((p) => p.method === method && p.row.route.path === path)) throw new Error(`registerRoute: ${scope} ${patternOf(method, path)} already has a handler`);
    const op = socketOperation(method, path);
    const route = { scope, method, path, userOnly: scope === 'host' && op.allow.length === 1 && op.allow[0] === 'user' };
    table.push(compile({ route, handler }, method, path));
  }

  /**
   * The scope guard (an agent's refusal, DAEMON-403), then the Host table, else the identity's Cell and its table; 404,
   * or 405 with the methods either table serves the path for. Every outcome is an answer; it rejects only when
   * req.signal aborted.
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

  /** The Host's first, each table in registration order. */
  routes(): StationRoute[] {
    return [...this.#host, ...this.#hub].map((p) => p.row.route);
  }

  /** hostAllow: the methods the Host rows serve the path for. */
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

interface Exchange {
  method: string;
  target: Target;
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
  identity: Identity;
  signal: AbortSignal;
}

const EMPTY = new Uint8Array(0);

/** The path alone for every method. */
function patternOf(method: string, path: string): string {
  return method === '' ? path : `${method} ${path}`;
}

/** Lower-case names, without what the identity already carries. */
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
  return { ...res, headers, body: res.body ?? EMPTY };
}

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

function plain(status: number, text: string, extra: Record<string, string> = {}): EngineResponse {
  return { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', ...extra }, body: Buffer.from(text) };
}

const NOT_FOUND = Object.freeze(plain(404, '404 page not found\n'));
/** For a request target that does not parse. */
const BAD_REQUEST: EngineResponse = Object.freeze({ status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: Buffer.from('400 Bad Request') });

function methodNotAllowed(allow: readonly string[]): EngineResponse {
  return plain(405, 'Method Not Allowed\n', { allow: allow.join(', ') });
}
