// @polyforge/pf/transport — the CLI's station socket client
// (Go: internal/polyforge/cli/
// daemon.go DaemonClient/do/parseWireError and cli.go newProxyClient/
// daemonDownTransport). HTTP/1.1 written by hand over node:net (bin/pf
// never loads node:http — A1 H2): one request per connection, written whole
// with `Connection: close` and never half-closed (A1 S1); the answer framed
// by Content-Length, chunked, or the server's close. The wire is
// interface.md §2.

import { AihubClient, decodeAnswer, query, type HubTransport } from '@polyforge/hub';
import { ENGINE_TIMEOUT_MS, StationDownError, engineHost, parseWireError, proxyBase } from '@polyforge/execution';
import type { EngineTransport } from '@polyforge/contract/host';

import { DialError, udsExchange } from './uds.ts';

export { DialError, ExchangeAbortedError, errnoText, udsExchange, type UdsAnswer, type UdsExchange } from './uds.ts';
// The call over any engine transport and its wire errors live in the execution package;
// this file keeps only the CLI's own socket dialer and the AIHub proxy over it.

/** Interactive sessions carry their station session id on mailbox requests; step, butler and task tokens keep their own identity. */
export function withStationSession(engine: EngineTransport, env: Readonly<Record<string, string | undefined>>): EngineTransport {
  const session = (env.PF_STATION_SESSION ?? '').trim();
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session);
  if (!uuid || env.PF_WI_ID || env.PF_TASK_ID || env.PF_STEP_TOKEN || env.PF_BUTLER_TOKEN) return engine;
  return { request: req => engine.request({ ...req, headers: { ...req.headers, 'X-Pf-Station-Session': session } }) };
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

/** Holds the host's test gate for `command`: resolves when it is granted, however long that takes; the call it returns gives it back. */
export async function holdExclusive(socket: string, token: string, command: string): Promise<() => void> {
  const body = Buffer.from(JSON.stringify({ command }));
  const headers: [string, string][] = [['Host', engineHost], ['Content-Type', 'application/json'], ['Content-Length', String(body.length)],
    ...(token ? [['Authorization', 'Bearer ' + binary(token)] as [string, string]] : []), ['Connection', 'close']];
  const answer = await udsExchange({ socket, method: 'POST', target: '/ops/exclusive', headers, body, hold: true });
  const { status, release } = answer;
  if (status === 200 && release) return release;
  release?.();
  throw parseWireError(status, answer.body);
}

function stationDownDetail(socket: string, reason: string): string {
  return `the daemon does not answer (dial unix ${socket}: ${reason}): AIHub business goes through the daemon's Cell connection and never dials a Hub directly — start the station (open the Polyforge app and connect to this host); pf doctor works without it`;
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


/** The socket calls' query string: the hub client's own encoder over a record of fields. */
export function watchQuery(fields: Record<string, string>): string {
  return query(new URLSearchParams(fields));
}
