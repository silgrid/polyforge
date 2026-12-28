// Probing and signing in to a remote host with its saved key, by the rules of its /api/web-auth
// (packages/identity/src/auth.ts): GET is open and reports { enabled, authenticated }; POST { password } sets the
// pi_web_session cookie (12 h) or answers 401, and 429 with retry-after after 8 failures a minute; a wrong Host gets 403
// before any route. The request function is bound to the host's own partition, so the cookie lands where its page reads it.
import type { ClientRequest, IncomingMessage, Net, Session } from 'electron';
import { connect as tlsConnect } from 'node:tls';
import { isIP } from 'node:net';
import type { WorkstationStatus } from '@polyforge/ui/kit/browser';
import type { WorkstationFailure, WorkstationFailureCode, WorkstationResult } from '../shared/client-app-bridge.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';

const { fail } = WORKSTATION_COPY;
const PROBE_TIMEOUT = 5_000;
const LOGIN_TIMEOUT = 10_000;
const defaultMaxBody = 64 * 1024;

export type AuthRequest = ((request: {
  method: 'GET' | 'POST' | 'DELETE';
  body?: string;
    /** 'omit' neither sends nor stores the partition's cookies. */
  credentials: 'include' | 'omit';
  timeout: number;
}) => Promise<{ status: number; body: string; retryAfter?: string }>) & {
  origin?: string;
    /** Only for an http:// origin; netRequest writes it. */
  probeTls?: () => Promise<boolean>;
};

/** One handshake, without certificate verification or an HTTP request. */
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

/** A redirect is refused: the host answers /api/web-auth itself. */
export class AuthNetworkError extends Error {
  readonly kind: 'timeout' | 'tls' | 'unreachable' | 'redirect';

  constructor(kind: AuthNetworkError['kind'], detail: string = kind) {
    super(detail);
    this.kind = kind;
  }
}

/** `message`: Chromium's error text. */
export function networkErrorKind(message: string): AuthNetworkError['kind'] {
  if (/redirect/i.test(message)) return 'redirect';
  if (/ERR_(?:CERT_|SSL_|BAD_SSL_|CERTIFICATE_)/.test(message)) return 'tls';
  if (/ERR_(?:CONNECTION_)?TIMED_OUT/.test(message)) return 'timeout';
  return 'unreachable';
}

/** Header names are in lower case, each with its first value. */
export type NetAnswer = { status: number; body: Buffer; headers: Record<string, string> };

/**
 * One request through Electron's network stack in the host's partition, so the page's trust and cookies apply. `origin`
 * makes Chromium send the Origin header and count the request same-origin (Sec-Fetch-Site), which the host requires of a
 * POST or DELETE. `signal` abandons it at once; that and a body over `maxBody` bytes fail as unreachable. Fails with an
 * AuthNetworkError.
 */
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
        try { request.abort(); } catch { /* already ended */ }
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

/** `name`: the host's name, or its address while it has none. */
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

/** What a TLS listener (Go's, so Caddy's) answers a plain HTTP request with: the saved HTTP address's port serves HTTPS now. */
const httpsFront = /^Client sent an HTTP request to an HTTPS server\./;

/** Whether the address is a Polyforge host for this Host header, and signed in. */
async function ask(request: AuthRequest, name: string, credentials: 'include' | 'omit'): Promise<HostAnswer> {
  let response;
  try {
    response = await request({ method: 'GET', credentials, timeout: PROBE_TIMEOUT });
  } catch (error) { return networkFailure(request, error, name); }
  if (response.status === 400 && httpsFront.test(response.body)) return authFailure('https-required', name);
    // A GET without an Origin header passes the host's origin check, so its only 403 is the Host check.
  if (response.status === 403) return authFailure('host-mismatch', name);
  if (response.status >= 500) return authFailure('unreachable', name);
  const answer = json(response.body) as { enabled?: unknown; authenticated?: unknown } | undefined;
  if (response.status !== 200 || answer?.enabled !== true || typeof answer.authenticated !== 'boolean') {
    return authFailure('not-workstation', name);
  }
  return { ok: true, authenticated: answer.authenticated };
}

export type ProbeAnswer = { status: 'online' } | { status: 'host-mismatch' } | { status: 'https-required' } | { status: 'offline'; code: WorkstationFailureCode };

/** Credentials omitted: it says whether the host answers, not whether the key works. */
export async function probe(request: AuthRequest): Promise<ProbeAnswer> {
  const answer = await ask(request, '', 'omit');
  if (answer.ok) return { status: 'online' };
  if (answer.code === 'host-mismatch') return { status: 'host-mismatch' };
  if (answer.code === 'https-required') return { status: 'https-required' };
  return { status: 'offline', code: answer.code };
}

type SignIn = {
  request: AuthRequest;
    /** For the failure sentences. */
  name: string;
  key: string;
    /** Checked after a successful POST. */
  hasCookie: () => Promise<boolean>;
    /** Keep a login the partition already has (open), or always check the key (test, a changed key, signInAgain). */
  reuse: boolean;
};

/** Every failure comes back as a value with the code the page acts on; nothing throws. */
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
    // A 200 that left no cookie (a proxy dropping Set-Cookie) is no login.
  if (!await hasCookie()) return authFailure('not-workstation', name);
  return { ok: true };
}
