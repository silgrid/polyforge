// @polyforge/pf-cli/transport — the CLI's station socket client
// (polyforge#286 dev.29 C0, TS-SPLIT F6; Go: internal/polyforge/cli/
// daemon.go DaemonClient/do/parseWireError and cli.go newProxyClient/
// daemonDownTransport). HTTP/1.1 written by hand over node:net (bin/pf
// never loads node:http — A1 H2): one request per connection, written whole
// with `Connection: close` and never half-closed (A1 S1); the answer framed
// by Content-Length, chunked, or the server's close. The wire is
// interface.md §2.

import type { AihubClient, HubTransport } from '@polyforge/pf-core/aihub';
import type { PfError } from '@polyforge/pf-core/errors';
import type { EngineTransport, RawJSON } from '../kernel/op.ts';

/** The decorative base URL of the station-mediated AIHub client (the socket is dialled; /aihub is the proxy route). */
export const proxyBase = 'http://pf-daemon/aihub';
/** The decorative host of engine requests (Go: "http://daemon" + path). */
export const engineHost = 'daemon';
/** Go's DaemonClient timeout. */
export const ENGINE_TIMEOUT_MS = 120_000;
/** Go's hostIndex bound on GET /profiles. */
export const INDEX_TIMEOUT_MS = 5_000;

/** The station socket could not be dialled (Go: *net.OpError, Op "dial"): "dial unix <sock>: connect: <strerror>". */
export class DialError extends Error {
  readonly socket: string;
  /** Go's syscall error text, e.g. "connect: no such file or directory" */
  readonly reason: string;
  constructor(socket: string, reason: string, options?: ErrorOptions) {
    super(`dial unix ${socket}: ${reason}`, options);
    this.name = 'DialError';
    this.socket = socket;
    this.reason = reason;
  }
}

/** A request that did not complete (Go: *url.Error): `<Op> "<url>": <cause>`. */
export class RequestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RequestError';
  }
}

/** The station transport's options. */
export interface UdsOptions {
  socket: string;
  /** X-PF-Profile on every request ("" = none) */
  profile?: string;
  /** the resolver's fail-closed answer: every request answers it before any dial (Go: ProfileErr) */
  refusal?: Error | null;
  /** Authorization: Bearer on every request (PF_STEP_TOKEN / PF_TASK_TOKEN; "" = the user face) */
  token?: string;
  /** default ENGINE_TIMEOUT_MS */
  timeoutMs?: number;
}

/** The CLI's EngineTransport over the station socket. */
export function udsTransport(opts: UdsOptions): EngineTransport {
  throw new Error('unimplemented: udsTransport');
}

/** callEngine's options (Go: do's query, body, header). */
export interface CallOptions {
  /** the encoded query, without "?" ("" = none) */
  query?: string;
  /** a JSON body (marshalled with Go's encoding/json rules: GoTyped/OrderedObject keep their order, a plain object is a map); undefined/null = none */
  body?: unknown;
  header?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}

/**
 * Go DaemonClient.do: one engine request; a 2xx answer's body as is, any
 * other status a PfError (the envelope, else HTTP-<status> with the trimmed
 * body); a failed exchange a RequestError naming the call.
 */
export async function callEngine(engine: EngineTransport, method: string, path: string, opts: CallOptions = {}): Promise<RawJSON> {
  throw new Error('unimplemented: callEngine');
}

/** Go parseWireError: the api.Error envelope of a non-2xx body, else HTTP-<status> with the trimmed body. */
export function parseWireError(status: number, body: Uint8Array): PfError {
  throw new Error('unimplemented: parseWireError');
}

/** The AIHub client's HubTransport over the station socket (the /aihub proxy route); a dial failure is DAEMON-410. */
export function udsHubTransport(opts: { socket: string; token?: string }): HubTransport {
  throw new Error('unimplemented: udsHubTransport');
}

/**
 * Go newProxyClient: an AihubClient at proxyBase whose exchanges go over
 * the station socket, stamped with the routed Cell (profile "" = none) and
 * the token; refusal (the resolver's answer) refuses every call before any
 * dial; 120 s timeout.
 */
export function newProxyClient(socket: string, profile: string, opts: { token?: string; refusal?: Error | null } = {}): AihubClient {
  throw new Error('unimplemented: newProxyClient');
}
