import type { ClientRequest, IncomingMessage, Net, Session } from 'electron';
import { connect as tlsConnect } from 'node:tls';
import { isIP } from 'node:net';
import type { WorkstationFailure, WorkstationFailureCode, WorkstationResult, WorkstationStatus } from '../shared/client-app-bridge.ts';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';

const { fail } = WORKSTATION_COPY;
const PROBE_TIMEOUT = 5_000;
const LOGIN_TIMEOUT = 10_000;
const defaultMaxBody = 64 * 1024;

export type AuthRequest = ((request: {
  method: 'GET' | 'POST' | 'DELETE';
  body?: string;
  credentials: 'include' | 'omit';
  timeout: number;
}) => Promise<{ status: number; body: string; retryAfter?: string }>) & {
  origin?: string;
  probeTls?: () => Promise<boolean>;
};

export function tlsReachable(origin: string, timeoutMs = 3000): Promise<boolean> {
  let url: URL;
  try { url = new URL(origin); } catch { return Promise.resolve(false); }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  return new Promise(resolve => {
    let done = false;
    const finish = (value: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(value);
    };
    const socket = tlsConnect({ host, port, ...(isIP(host) ? {} : { servername: host }), rejectUnauthorized: false, timeout: timeoutMs });
    socket.once('secureConnect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

export class AuthNetworkError extends Error {
  readonly kind: 'timeout' | 'tls' | 'unreachable' | 'redirect';

  constructor(kind: AuthNetworkError['kind'], detail: string = kind) {
    super(detail);
    this.kind = kind;
  }
}

export function networkErrorKind(message: string): AuthNetworkError['kind'] {
  if (/redirect/i.test(message)) return 'redirect';
  if (/ERR_(?:CERT_|SSL_|BAD_SSL_|CERTIFICATE_)/.test(message)) return 'tls';
  if (/ERR_(?:CONNECTION_)?TIMED_OUT/.test(message)) return 'timeout';
  return 'unreachable';
}

export type NetAnswer = { status: number; body: Buffer; headers: Record<string, string> };

/** `origin` makes Chromium send the Origin header and count the request same-origin, as the host requires of a write. */
export function netCall(net: Pick<Net, 'request'>, profile: Session, origin: string, path: string, { method, body, credentials, timeout, maxBody, signal }: {
  method: 'GET' | 'POST' | 'DELETE'; body?: string; credentials: 'include' | 'omit'; timeout: number; maxBody: number; signal?: AbortSignal;
}): Promise<NetAnswer> {
  return new Promise((resolve, reject) => {
    let request: ClientRequest;
    let done = false;
    const abandon = () => finish(new AuthNetworkError('unreachable', 'Abandoned.'));
    const finish = (error?: AuthNetworkError, value?: NetAnswer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abandon);
      if (error) {
        try { request.abort(); } catch {}
        reject(error);
      } else resolve(value!);
    };
    const timer = setTimeout(() => finish(new AuthNetworkError('timeout')), timeout);
    if (signal?.aborted) return abandon();
    signal?.addEventListener('abort', abandon, { once: true });
    try {
      request = net.request({
        method, url: `${origin}${path}`, session: profile, origin, credentials, redirect: 'error', cache: 'no-store',
      });
    } catch (error) {
      finish(new AuthNetworkError(networkErrorKind(String(error)), String(error)));
      return;
    }
    request.on('response', (response: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > maxBody) finish(new AuthNetworkError('unreachable', 'Response too large.'));
        else chunks.push(chunk);
      });
      response.on('end', () => {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) headers[name.toLowerCase()] = Array.isArray(value) ? value[0] : String(value);
        finish(undefined, { status: response.statusCode, body: Buffer.concat(chunks), headers });
      });
      response.on('error', () => finish(new AuthNetworkError('unreachable')));
    });
    request.on('error', error => finish(new AuthNetworkError(networkErrorKind(error.message), error.message)));
    if (body !== undefined) {
      request.setHeader('content-type', 'application/json');
      request.end(body);
    } else request.end();
  });
}

export function netRequest(net: Pick<Net, 'request'>, profile: Session, origin: string, path = '/api/web-auth', signal?: AbortSignal): AuthRequest {
  const request: AuthRequest = async ({ method, body, credentials, timeout }) => {
    const answer = await netCall(net, profile, origin, path, { method, body, credentials, timeout, maxBody: defaultMaxBody, signal });
    const retryAfter = answer.headers['retry-after'];
    return { status: answer.status, body: answer.body.toString('utf8'), ...(retryAfter && { retryAfter }) };
  };
  request.origin = origin;
  if (origin.startsWith('http://')) request.probeTls = () => tlsReachable(origin);
  return request;
}

function json(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

type AuthFailureCode = Extract<WorkstationFailureCode,
  'key-rejected' | 'rate-limited' | 'host-mismatch' | 'tls' | 'unreachable' | 'timeout' | 'not-workstation' | 'https-required'>;

export function authFailure(code: AuthFailureCode, name: string, retryAfter?: number): WorkstationFailure {
  const message = {
    'key-rejected': fail.keyRejected(name),
    'rate-limited': fail.rateLimited(retryAfter ?? 60),
    'host-mismatch': fail.hostMismatch,
    tls: fail.tls(name),
    unreachable: fail.offline(name),
    timeout: fail.timeout,
    'not-workstation': fail.notWorkstation,
    'https-required': fail.httpsOnly,
  }[code];
  return {
    ok: false, code, message,
    ...(code === 'key-rejected' && { field: 'key' as const }),
    ...((code === 'host-mismatch' || code === 'https-required') && { field: 'origin' as const }),
    ...(code === 'rate-limited' && { retryAfter: retryAfter ?? 60 }),
  };
}

async function networkFailure(request: AuthRequest, error: unknown, name: string): Promise<WorkstationFailure> {
  if (!(error instanceof AuthNetworkError)) return authFailure('unreachable', name);
  if (request.origin?.startsWith('http://') && request.probeTls && await request.probeTls().catch(() => false)) {
    return authFailure('https-required', name);
  }
  return authFailure(error.kind === 'redirect' ? 'not-workstation' : error.kind, name);
}

export function failureStatus(code: WorkstationFailureCode): WorkstationStatus | undefined {
  if (code === 'unreachable' || code === 'timeout' || code === 'tls') return 'offline';
  if (code === 'host-mismatch') return 'host-mismatch';
  return undefined;
}

type HostAnswer = { ok: true; authenticated: boolean } | WorkstationFailure;

/** What a TLS listener (Go's, so Caddy's) answers a plain HTTP request with. */
const httpsFront = /^Client sent an HTTP request to an HTTPS server\./;

async function ask(request: AuthRequest, name: string, credentials: 'include' | 'omit'): Promise<HostAnswer> {
  let response;
  try {
    response = await request({ method: 'GET', credentials, timeout: PROBE_TIMEOUT });
  } catch (error) { return networkFailure(request, error, name); }
  if (response.status === 400 && httpsFront.test(response.body)) return authFailure('https-required', name);
  if (response.status === 403) return authFailure('host-mismatch', name);
  if (response.status >= 500) return authFailure('unreachable', name);
  const answer = json(response.body) as { enabled?: unknown; authenticated?: unknown } | undefined;
  if (response.status !== 200 || answer?.enabled !== true || typeof answer.authenticated !== 'boolean') {
    return authFailure('not-workstation', name);
  }
  return { ok: true, authenticated: answer.authenticated };
}

export type ProbeAnswer = { status: 'online' } | { status: 'host-mismatch' } | { status: 'https-required' } | { status: 'offline'; code: WorkstationFailureCode };

export async function probe(request: AuthRequest): Promise<ProbeAnswer> {
  const answer = await ask(request, '', 'omit');
  if (answer.ok) return { status: 'online' };
  if (answer.code === 'host-mismatch') return { status: 'host-mismatch' };
  if (answer.code === 'https-required') return { status: 'https-required' };
  return { status: 'offline', code: answer.code };
}

type SignIn = {
  request: AuthRequest;
  name: string;
  key: string;
  hasCookie: () => Promise<boolean>;
  reuse: boolean;
};

export async function signIn({ request, name, key, hasCookie, reuse }: SignIn): Promise<WorkstationResult> {
  const answer = await ask(request, name, reuse ? 'include' : 'omit');
  if (!answer.ok) return answer;
  if (reuse && answer.authenticated) return { ok: true };
  let response;
  try {
    response = await request({ method: 'POST', body: JSON.stringify({ password: key }), credentials: 'include', timeout: LOGIN_TIMEOUT });
  } catch (error) { return networkFailure(request, error, name); }
  if (response.status === 401) return authFailure('key-rejected', name);
  if (response.status === 429) {
    const seconds = Number(response.retryAfter);
    return authFailure('rate-limited', name, Number.isInteger(seconds) && seconds > 0 ? seconds : 60);
  }
  if (response.status === 403) return authFailure(/Host/.test(response.body) ? 'host-mismatch' : 'not-workstation', name);
  if (response.status >= 500) return authFailure('unreachable', name);
  const result = json(response.body) as { ok?: unknown } | undefined;
  if (response.status !== 200 || result?.ok !== true) return authFailure('not-workstation', name);
  if (!await hasCookie()) return authFailure('not-workstation', name);
  return { ok: true };
}
