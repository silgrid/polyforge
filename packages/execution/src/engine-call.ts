// engine-call.ts — the engine face's call client (moved from the pf CLI's transport, polyforge#572 T2D; Go:
// internal/polyforge/cli/daemon.go DaemonClient/do and cli.go newProxyClient's base): one request over any
// EngineTransport — the station's in-process dispatcher or the CLI's socket — with its wire errors as typed PfErrors,
// and the route client that carries the engine's operations. The CLI's socket dialer itself stays in the app
// (apps/pf/src/transport/uds.ts); the call and its errors are the engine domain's.

import { escapeWorkItemRef, op } from '@polyforge/hub';
import type { AihubClient } from '@polyforge/hub';
import { diagnosticString, GoRawJSON, PfError } from '@polyforge/kernel';
import { client } from '@polyforge/contract';
import { api, decode, encodeDocument, trimSpace } from '@polyforge/contract/host';
import type { EngineTransport } from '@polyforge/contract/host';

type RawJSON = Buffer;

/** The decorative base URL of the station-mediated AIHub client (the socket is dialled; /aihub is the proxy route). */
export const proxyBase = 'http://pf-daemon/aihub';
/** The decorative host of engine requests (Go: "http://daemon" + path). */
export const engineHost = 'daemon';
/** Go's DaemonClient timeout. */
export const ENGINE_TIMEOUT_MS = 120_000;
/** Go's hostIndex bound on GET /profiles. */
export const INDEX_TIMEOUT_MS = 5_000;

/** A request that did not complete (Go: *url.Error): `<Op> "<url>": <cause>`. */
export class RequestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RequestError';
  }
}

/**
 * No station answered: DAEMON-410 that is no station's answer — the /aihub proxy's failed dial, or the station's own
 * in-process face while its engine does not run. A request that met it sent nothing.
 */
export class StationDownError extends PfError {
  constructor(detail: string, options?: ErrorOptions) {
    super('DAEMON-410', detail, undefined, options);
    this.name = 'StationDownError';
  }
}

/** One station socket route: its dial and the fail-closed refusal that may precede any dial. */
export interface StationRoute {
  socket: string;
  token: string;
  /** A failed resolution must reject before sending anything. */
  refusal?: Error | null;
  timeoutMs?: number;
}

/** Station callers dispatch in process; CLI callers use the same operations over the socket. */
export interface StationLink {
  engine(profile: string, route: StationRoute): EngineTransport;
  hub(profile: string, route: StationRoute): AihubClient;
}

/** The socket uses path-segment escaping, including literal plus signs and escaped parentheses. */
export function stationClient(engine: EngineTransport) {
  return client(({ method, path, body, signal }) => callEngine(engine, method, path, { body, signal }), escapeWorkItemRef);
}

export interface CallOptions {
  /** the encoded query, without "?" ("" = none) */
  query?: string;
  /** Ordered documents retain field order; plain object keys are sorted. Null or undefined means no body. */
  body?: unknown;
  signal?: AbortSignal;
}

/**
 * Go DaemonClient.do: one engine request; a 2xx answer's body as is, any
 * other status a PfError (the envelope, else HTTP-<status> with the trimmed
 * body); a failed exchange a RequestError naming the call; a refusal the
 * transport answers before any dial (the resolver's) as it is.
 */
export async function callEngine(engine: EngineTransport, method: string, path: string, opts: CallOptions = {}): Promise<RawJSON> {
  const target = opts.query ? `${path}?${opts.query}` : path;
  const headers: Record<string, string> = {};
  let payload: Buffer | null = null;
  if (opts.body !== undefined && opts.body !== null) {
    payload = Buffer.from(encodeDocument(opts.body), 'utf8');
    headers['Content-Type'] = 'application/json';
  }
  let res;
  try {
    res = await engine.request({ method, path: target, headers, body: payload, signal: opts.signal });
  } catch (e) {
    if (e instanceof PfError) throw e;
    throw new RequestError(`${op(method)} ${diagnosticString(`http://${engineHost}${target}`)}: ${(e as Error).message}`, { cause: e });
  }
  if (res.status < 200 || res.status > 299) throw parseWireError(res.status, res.body);
  const b = res.body;
  return Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength);
}

/** Go parseWireError: the api.Error envelope of a non-2xx body, else HTTP-<status> with the trimmed body. */
export function parseWireError(status: number, body: Uint8Array): PfError {
  const text = Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8');
  let ae: api.Error | undefined;
  try {
    ae = decode(api.Error, text);
  } catch {
    ae = undefined;
  }
  if (ae && ae.code) return new PfError(ae.code, ae.detail ?? '', ae.extra instanceof GoRawJSON ? ae.extra : undefined);
  return new PfError(`HTTP-${status}`, trimSpace(text));
}
