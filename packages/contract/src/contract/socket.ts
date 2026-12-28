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
  method: string;
  /** The route path plus "?" and the encoded query when there is one. */
  path: string;
  /** The carrier adds its own (Host, Content-Length, Authorization, X-PF-Profile). */
  headers?: Readonly<Record<string, string>>;
  body?: Uint8Array | null;
  signal?: AbortSignal;
}

/** Every status is an answer, not an error. Header names are lower-case, one value each. */
export interface EngineResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  /** The body is all there is to say, but the socket face keeps the answer open until the caller leaves (its signal). */
  hold?: boolean;
}

/**
 * The carrier of engine requests. The CLI's, over the station socket, stamps the routed Cell (X-PF-Profile) and the
 * step or task token (Authorization: Bearer); the station has one in process. A rejection is a transport failure: the
 * request did not complete.
 */
export interface EngineTransport {
  request(req: EngineRequest): Promise<EngineResponse>;
}

/** The layer a route is served at: the Host's own table, or the routed Cell's (a request no Host row serves). */
export type Scope = 'host' | 'cell';

/** The human session: no Authorization header (the socket is 0600) or an in-process call of the workstation service. */
export interface UserIdentity {
  readonly kind: 'user';
  /** The Cell the request names (X-PF-Profile); '' = none, i.e. the default Cell. */
  readonly profile: string;
}

/** Agent routing follows claims.cell, never the request profile. */
export interface AgentIdentity {
  readonly kind: TokenKind;
  readonly claims: Readonly<Claims>;
}

export type Identity = UserIdentity | AgentIdentity;

/** Serves a request that names no Cell. */
export const DEFAULT_PROFILE = 'default';

/** The assembly adds a serving Cell's own fields by declaration merging. */
export interface Hub {
  readonly profile: string;
}

export interface HubResolver {
  /** Never answers another Cell: throws DAEMON-404 for an unknown profile or a Cell with no live runtime. */
  resolve(profile: string): Hub;
}

export interface RouteRequest {
  /** As sent, upper-case; a GET route also serves HEAD (the socket face drops the body). */
  readonly method: string;
  /** The escaped path, no query: the /aihub proxy forwards it byte for byte. */
  readonly path: string;
  /** Without "?". */
  readonly rawQuery: string;
  /** The pattern's wildcards, each unescaped: {wi}, {id}, {profile}, {path...}. */
  readonly params: Readonly<Record<string, string>>;
  /** Lower-case names; never authorization or x-pf-profile (the identity carries what they meant). */
  readonly headers: Readonly<Record<string, string>>;
  /** The whole body (empty = none), at most MAX_BODY_BYTES; a handler bounds its own read below that. */
  readonly body: Uint8Array;
  readonly identity: Identity;
  /** null at the host scope. */
  readonly hub: Hub | null;
  /** Aborts when the caller is gone or the station stops. */
  readonly signal: AbortSignal;
}

/** A thrown PfError answers its envelope; any other throw answers DAEMON-500. */
export type RouteHandler = (req: RouteRequest) => Promise<EngineResponse>;

export interface RoutePattern {
  readonly scope: Scope;
  /** "" = every method (the /aihub proxy). */
  readonly method: string;
  /** A Go 1.22 ServeMux pattern: /jobs/{wi}/answer, {path...}. */
  readonly path: string;
}

export interface Route<D> extends RoutePattern {
  readonly handler: (deps: D) => RouteHandler;
}

export function bindSocket<D>(operation: Operation, scope: Scope, handler: Route<D>['handler']): Route<D> {
  return { scope, method: operation.method === '*' ? '' : operation.method, path: operation.path, handler };
}

export interface SocketRegistrar {
  registerRoute(method: string, path: string, scope: Scope, handler: RouteHandler): void;
}

/**
 * `json` is a gojson marshal output; the body ends in "
 * ", as json.Encoder writes it.
 */
export function answerJSON(status: number, json: string): EngineResponse {
  return { status, headers: { 'content-type': 'application/json' }, body: Buffer.from(json + '\n') };
}

export function answerError(code: string, detail: string): EngineResponse {
  return envelope(new PfError(code, detail));
}

/** A PfError anywhere down the cause chain verbatim, anything else DAEMON-500 with its message. */
export function answerErrorOf(err: unknown): EngineResponse {
  const pe = asPfError(err);
  if (pe !== null) return envelope(pe);
  return answerError(ERROR_CODES.ErrDaemonInternal, errorText(err));
}

function envelope(e: PfError): EngineResponse {
  return { status: e.httpStatus, headers: { 'content-type': 'application/json' }, body: Buffer.from(envelopeLine(e.toAPIError())) };
}
