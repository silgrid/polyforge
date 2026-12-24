import type { Operation } from '../op.ts';
import { PfError, asPfError, errorText } from '@polyforge/kernel';
import { ERROR_CODES } from './gen/errors.ts';
import { envelopeLine } from './envelope.ts';

export type TokenKind = 'step' | 'task' | 'butler';

/** What a token stands for: one dispatch of one work item on one Cell. */
export interface Claims {
  cell: string;
  project?: string;
  session?: string;
  wi: string;
  step: string;
  round: number;
  spawnN: number;
  kind: TokenKind;
}

export interface EngineRequest {
  /** GET | POST | PATCH | DELETE … */
  method: string;
  /** the request target: the route path plus "?" and the encoded query when there is one */
  path: string;
  /** extra request headers; the carrier adds its own (Host, Content-Length, Authorization, X-PF-Profile) */
  headers?: Readonly<Record<string, string>>;
  /** the body bytes (JSON); null/undefined = none */
  body?: Uint8Array | null;
  /** ends the request (Go: the request's context) */
  signal?: AbortSignal;
}

/** The station's answer: status, headers (lower-cased names, one value each), body bytes. Every status is an answer, not an error. */
export interface EngineResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  /** The body is all there is to say, but the socket face keeps the answer open until the caller leaves (its signal). */
  hold?: boolean;
}

/**
 * The carrier of engine requests. CLI: the station socket (the pf app's transport), which stamps the routed Cell
 * (X-PF-Profile) and the step/task token (Authorization: Bearer). Station: its in-process dispatcher. A rejection is
 * a transport failure — the request did not complete.
 */
export interface EngineTransport {
  request(req: EngineRequest): Promise<EngineResponse>;
}

/** The layer a route is served at: the Host's own table, or the routed Cell's (a request no Host row serves). */
export type Scope = 'host' | 'cell';

/** The human session: no Authorization header (the socket is 0600) or an in-process call of the workstation service. */
export interface UserIdentity {
  readonly kind: 'user';
  /** the Cell the request names (X-PF-Profile); "" = none, i.e. the default Cell */
  readonly profile: string;
}

/** Agent routing follows claims.cell, never the request profile. */
export interface AgentIdentity {
  /** = claims.kind */
  readonly kind: TokenKind;
  readonly claims: Readonly<Claims>;
}

/** Who calls, as the guard established it. */
export type Identity = UserIdentity | AgentIdentity;

/** Go cellcfg.DefaultProfile: the Cell a request naming none is served by. */
export const DEFAULT_PROFILE = 'default';

/**
 * A serving Cell. Its fields belong to the assembly (E5/E6), which adds them by declaration merging:
 * `declare module './index.ts' { interface Hub { … } }`.
 */
export interface Hub {
  readonly profile: string;
}

/** The Host's Cell registry, as the dispatcher needs it (E5 implements; Go Host.routeTo). */
export interface HubResolver {
  /**
   * The serving Cell of a profile (DEFAULT_PROFILE for the default Cell). Throws a PfError — DAEMON-404 for an
   * unknown profile or a Cell with no live runtime, with Go's details — never answers another Cell.
   */
  resolve(profile: string): Hub;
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
  readonly hub: Hub | null;
  /** aborts when the caller is gone or the station stops */
  readonly signal: AbortSignal;
}

/** A route's handler. A thrown PfError answers its envelope; any other throw answers DAEMON-500 (Go writeErrOf). */
export type RouteHandler = (req: RouteRequest) => Promise<EngineResponse>;

/** Where a row is served: its layer and its Go 1.22 ServeMux pattern. */
export interface RoutePattern {
  readonly scope: Scope;
  /** "" = every method (the /aihub proxy) */
  readonly method: string;
  /** the pattern's path, e.g. /jobs/{wi}/answer */
  readonly path: string;
}

/** One row of a station module's route table: its pattern and the handler the module's dependencies make. */
export interface Route<D> extends RoutePattern {
  readonly handler: (deps: D) => RouteHandler;
}

export function bindSocket<D>(operation: Operation, scope: Scope, handler: Route<D>['handler']): Route<D> {
  return { scope, method: operation.method === '*' ? '' : operation.method, path: operation.path, handler };
}

export interface SocketRegistrar {
  registerRoute(method: string, path: string, scope: Scope, handler: RouteHandler): void;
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
  return answerError(ERROR_CODES.ErrDaemonInternal, errorText(err));
}

function envelope(e: PfError): EngineResponse {
  return { status: e.httpStatus, headers: { 'content-type': 'application/json' }, body: Buffer.from(envelopeLine(e.toAPIError())) };
}
