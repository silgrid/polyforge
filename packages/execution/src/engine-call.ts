// One engine request over any EngineTransport, the station's in-process dispatcher or the CLI's socket, with its wire
// errors as typed PfErrors. The CLI's socket dialer stays in apps/pf/src/transport/uds.ts.

import { escapeWorkItemRef, op } from '@polyforge/hub';
import type { AihubClient } from '@polyforge/hub';
import { diagnosticString, GoRawJSON, PfError } from '@polyforge/kernel';
import { client } from '@polyforge/contract';
import { api, decode, encodeDocument, trimSpace } from '@polyforge/contract/host';
import type { EngineTransport } from '@polyforge/contract/host';

type RawJSON = Buffer;

/** The host is never resolved: the socket is dialled, and /aihub is the station's proxy route. */
export const proxyBase = 'http://pf-daemon/aihub';
export const engineHost = 'daemon';
export const ENGINE_TIMEOUT_MS = 120_000;
/** The bound on GET /profiles. */
export const INDEX_TIMEOUT_MS = 5_000;

/** A request that did not complete: `<Op> "<url>": <cause>`. */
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
 * A 2xx answer's body as is; any other status is a PfError, a failed exchange a RequestError naming the call. A refusal
 * the transport answers before any dial (the resolver's) passes through as it is.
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

/** The api.Error envelope, else HTTP-<status> with the trimmed body. */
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
