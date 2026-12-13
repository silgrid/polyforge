// @polyforge/pf/transport — the CLI's station socket client
// (polyforge#286 dev.29 C0, TS-SPLIT F6; Go: internal/polyforge/cli/
// daemon.go DaemonClient/do/parseWireError and cli.go newProxyClient/
// daemonDownTransport). HTTP/1.1 written by hand over node:net (bin/pf
// never loads node:http — A1 H2): one request per connection, written whole
// with `Connection: close` and never half-closed (A1 S1); the answer framed
// by Content-Length, chunked, or the server's close. The wire is
// interface.md §2.

import { AihubClient, decodeAnswer, type HubTransport } from '@polyforge/hub';
import { GoRawJSON } from '../../../../packages/kernel/src/index.ts';
import { api, decode, go, marshal } from '../../../../packages/contract/index.ts';
import { asPfError, PfError } from '@polyforge/kernel';
import type { EngineTransport, RawJSON } from '../kernel/op.ts';
import { client } from '@polyforge/contract';
import { goQuote, GoValues, pathEscape, trimSpace } from '@polyforge/pf-core/gostd';

import { DialError, udsExchange } from './uds.ts';

export { DialError, ExchangeAbortedError, errnoText, udsExchange, type UdsAnswer, type UdsExchange } from './uds.ts';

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

/** Whether a station request went unanswered: its exchange did not complete, or no station runs (StationDownError). */
export function noStationAnswer(err: unknown): boolean {
  const ae = asPfError(err);
  return ae === null || ae instanceof StationDownError;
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

/** A string's UTF-8 bytes as a binary (latin1) string: request lines and headers go out as bytes. */
const binary = (s: string): string => Buffer.from(s, 'utf8').toString('latin1');

/** textproto.CanonicalMIMEHeaderKey for a token key ("x-pf-profile" → "X-Pf-Profile"). */
function canonicalKey(k: string): string {
  if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(k)) return k;
  return k.toLowerCase().replace(/(^|-)([a-z])/g, (_m, p: string, c: string) => p + c.toUpperCase());
}

/** Go's urlErrorOp: "Get", "Post", … */
function goOp(method: string): string {
  return method === '' ? 'Get' : method[0] + method.slice(1).toLowerCase();
}

/** The CLI's EngineTransport over the station socket. */
export function udsTransport(opts: UdsOptions): EngineTransport {
  return {
    async request(req) {
      if (opts.refusal) throw opts.refusal;
      const body = req.body && req.body.length > 0 ? req.body : null;
      const headers: [string, string][] = [['Host', engineHost]];
      if (body) headers.push(['Content-Length', String(body.length)]);
      else if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') headers.push(['Content-Length', '0']);
      let own = false;
      for (const [k, v] of Object.entries(req.headers ?? {})) {
        const ck = canonicalKey(k);
        if (ck === 'X-Pf-Profile') own = true;
        headers.push([ck, binary(v.replace(/[\r\n]/g, ' '))]);
      }
      if (opts.profile && !own) headers.push(['X-Pf-Profile', binary(opts.profile)]);
      if (opts.token) headers.push(['Authorization', 'Bearer ' + binary(opts.token)]);
      headers.push(['Connection', 'close']);
      const signals = [AbortSignal.timeout(opts.timeoutMs ?? ENGINE_TIMEOUT_MS)];
      if (req.signal) signals.push(req.signal);
      const ans = await udsExchange({ socket: opts.socket, method: req.method, target: binary(req.path), headers, body, signal: AbortSignal.any(signals) });
      const h: Record<string, string> = {};
      for (const [k, vs] of Object.entries(ans.headers)) h[k] = vs[0] ?? '';
      return { status: ans.status, headers: h, body: ans.body };
    },
  };
}

/** The socket uses path-segment escaping, including literal plus signs and escaped parentheses. */
export function stationClient(engine: EngineTransport) {
  return client(({ method, path, body, signal }) => callEngine(engine, method, path, { body, signal }), pathEscape);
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
 * body); a failed exchange a RequestError naming the call; a refusal the
 * transport answers before any dial (the resolver's) as it is.
 */
export async function callEngine(engine: EngineTransport, method: string, path: string, opts: CallOptions = {}): Promise<RawJSON> {
  const target = opts.query ? `${path}?${opts.query}` : path;
  const headers: Record<string, string> = {};
  let payload: Buffer | null = null;
  if (opts.body !== undefined && opts.body !== null) {
    payload = Buffer.from(marshal(go.any, opts.body), 'utf8');
    headers['Content-Type'] = 'application/json';
  }
  Object.assign(headers, opts.header ?? {});
  let res;
  try {
    res = await engine.request({ method, path: target, headers, body: payload, signal: opts.signal });
  } catch (e) {
    if (e instanceof PfError) throw e;
    throw new RequestError(`${goOp(method)} ${goQuote(`http://${engineHost}${target}`)}: ${(e as Error).message}`, { cause: e });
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

/**
 * The detail of the /aihub proxy's dial failure (Go cli.go:121-123, the
 * remedy reworded for dev.29: `pf daemon ensure` and `pf profile` are gone,
 * the host's service manager runs the station).
 */
export function stationDownDetail(socket: string, reason: string): string {
  return `the daemon does not answer (dial unix ${socket}: ${reason}): AIHub business goes through the daemon's Cell connection and never dials a Hub directly — start the station (the host's service manager runs it); local commands (pf config, pf doctor, pf init) work without it`;
}

/** The AIHub client's HubTransport over the station socket (the /aihub proxy route); a dial failure is DAEMON-410. */
export function udsHubTransport(opts: { socket: string; token?: string; refusal?: Error | null }): HubTransport {
  return {
    async send(x) {
      if (opts.refusal) throw opts.refusal;
      const headers: [string, string][] = [];
      for (let i = 0; i + 1 < x.headers.length; i += 2) headers.push([x.headers[i]!, x.headers[i + 1]!]);
      if (opts.token) headers.push(['Authorization', 'Bearer ' + binary(opts.token)]);
      headers.push(['Connection', 'close']);
      let ans;
      try {
        ans = await udsExchange({ socket: opts.socket, method: x.method, target: x.requestURI, headers, body: x.body, signal: x.signal });
      } catch (e) {
        if (e instanceof DialError) throw new StationDownError(stationDownDetail(opts.socket, e.reason), { cause: e });
        throw e;
      }
      return decodeAnswer(ans.status, ans.headers, ans.body, x.gzip);
    },
  };
}

/**
 * Go newProxyClient: an AihubClient at proxyBase whose exchanges go over
 * the station socket, stamped with the routed Cell (profile "" = none) and
 * the token; refusal (the resolver's answer) refuses every call before any
 * dial; 120 s timeout.
 */
export function newProxyClient(socket: string, profile: string, opts: { token?: string; refusal?: Error | null; timeoutMs?: number } = {}): AihubClient {
  return new AihubClient(proxyBase, '', {
    header: profile !== '' ? { 'X-PF-Profile': profile } : undefined,
    timeoutMs: opts.timeoutMs ?? ENGINE_TIMEOUT_MS,
    transport: udsHubTransport({ socket, token: opts.token, refusal: opts.refusal }),
  });
}


export function watchQuery(fields: Record<string, string>): string {
  const query = new GoValues();
  for (const [key, value] of Object.entries(fields)) query.set(key, value);
  return query.encode();
}
