import { AihubClient, decodeAnswer, type HubTransport } from '@polyforge/hub';
import { ENGINE_TIMEOUT_MS, StationDownError, engineHost, parseWireError, proxyBase, stationClient, type OpContext } from '@polyforge/execution';
import { socket } from '@polyforge/contract';
import { ERROR_CODES, type EngineTransport } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';

import type { CliContext } from '../kernel/index.ts';
import { DialError, udsExchange } from './uds.ts';

export { DialError, ExchangeAbortedError, errnoText, udsExchange, type UdsAnswer, type UdsExchange } from './uds.ts';

type Env = Readonly<Record<string, string | undefined>>;

function stationSession(env: Env): string | undefined {
  const session = (env.PF_STATION_SESSION ?? '').trim();
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session);
  return uuid && !env.PF_WI_ID && !env.PF_TASK_ID && !env.PF_STEP_TOKEN && !env.PF_BUTLER_TOKEN ? session : undefined;
}

export function withStationSession(engine: EngineTransport, env: Env): EngineTransport {
  const session = stationSession(env);
  if (!session) return engine;
  return { request: req => engine.request({ ...req, headers: { ...req.headers, 'X-Pf-Station-Session': session } }) };
}

export function withAutomationRun(engine: EngineTransport, env: Env): EngineTransport {
  const run = (env.PF_AUTOMATION_RUN ?? '').trim();
  if (!run || env.PF_WI_ID || env.PF_TASK_ID || env.PF_STEP_TOKEN || env.PF_BUTLER_TOKEN) return engine;
  return { request: req => engine.request({ ...req, headers: { ...req.headers, 'X-Pf-Automation-Run': run } }) };
}

export async function sessionContext(cli: CliContext): Promise<OpContext> {
  const ctx = await cli.opContext();
  return { ...ctx, engine: withStationSession(ctx.engine, cli.env) };
}

export const localClient = (cli: CliContext) => stationClient(withStationSession(cli.engineFor(cli.explicitProfile(), cli.hostSocket()), cli.env));

export async function requireSession(cli: CliContext): Promise<void> {
  const refuse = (why: string) => new PfError(ERROR_CODES.ErrDaemonForbidden, `${why}在会话里让它开，或者到页面上点。`);
  if (!stationSession(cli.env)) throw refuse('这里不能开跑：');
  try { await localClient(cli)(socket.workflowStatus); }
  catch (error) { throw error instanceof PfError && error.code.endsWith('-403') ? refuse(`${error.message} `) : error; }
}

export interface UdsOptions {
  socket: string;
  profile?: string;
  refusal?: Error | null;
  token?: string;
  timeoutMs?: number;
}

const binary = (s: string): string => Buffer.from(s, 'utf8').toString('latin1');

function canonicalKey(k: string): string {
  if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(k)) return k;
  return k.toLowerCase().replace(/(^|-)([a-z])/g, (_m, p: string, c: string) => p + c.toUpperCase());
}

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

export function newProxyClient(socket: string, profile: string, opts: { token?: string; refusal?: Error | null; timeoutMs?: number } = {}): AihubClient {
  return new AihubClient(proxyBase, '', {
    header: profile !== '' ? { 'X-PF-Profile': profile } : undefined,
    timeoutMs: opts.timeoutMs ?? ENGINE_TIMEOUT_MS,
    transport: udsHubTransport({ socket, token: opts.token, refusal: opts.refusal }),
  });
}
