// The page's one way back from a lost login (a 401 while it works: the session cookie expired, or the host key was
// rotated and the host dropped every login). Every request that meets one waits for the same renewal (pi-web.ts
// Relogin), then goes again once. The Mac app holds the host's key and signs in again by itself; a phone app's
// shell (Android, iPhone) logs the device in again with its credential (bridge `reauth`); a browser holds neither, so the page asks for
// the key once (LoginRenewal.tsx). The pages that fetch on their own go through fetchWithLogin, by the same rules, and
// read their host's JSON through hostJson, whose failures are one HostError in the page's words.
import { probeTimeoutMs, requestAnswered, requestReporter } from './request-links.ts';
import type { RequestReporter } from './request-links.ts';
import type { ConnectionLink } from './connection-status.ts';
import { CommandOutcomeUnknown, errorText, HostUnavailable, HttpError, TimedOut, WriteRefused } from '@polyforge/contract';
import { hostUnavailableText, untouched } from './http-outcome.ts';
import type { Method } from './http-outcome.ts';
import { trackedFetch } from './page-debug.ts';
import { pageFetch } from './requests/page-fetch.ts';
import { isRecord, randomUuid, record, type CallRequest } from '@polyforge/contract';

export const renewalText = {
  title: '登录已过期，请重新输入主机密钥',
  /** Why the requests that waited for a cancelled prompt failed, and every one after it until a sign-in. */
  declined: '登录已过期，请重新输入主机密钥。',
  wrongKey: '主机密钥不正确，请重新输入。',
  /** A phone browser or Home Screen app signed in with a pairing code (PWA) has no key to type: the other way back. */
  pairAgain: '或在主机「对外访问 → 手机」里点「添加手机」重新生成配对码，用它重新登录。',
  macFailed: (reason: string) => `登录已过期，自动重新登录未成功：${reason}`,
  /** The phone app said why itself (device removed, host key rotated: scan again; offline); the page only fails. */
  shellFailed: '登录已过期，App 未能重新登录主机。',
};

/**
 * After a refused sign-in through the Mac app or a phone app's shell, lost logins fail at once with its reason for this
 * long: each refused device login counts towards the host's login limit (8 a minute per origin).
 */
const appRetryMs = 60_000;
/** A lost login right after a renewal is a request sent before it: it just goes again. */
const freshMs = 5_000;

type RenewalView = {
  /** The browser's prompt for the key, while one is open. */
  prompt?: { busy: boolean; error?: string };
  /** The prompt was cancelled: lost logins fail at once until the user signs in. */
  declined: boolean;
};

export type LoginRenewal = {
  /** pi-web.ts Relogin: resolves once the page's host has a login again; rejects with why it has none. */
  renew(): Promise<void>;
  subscribe(listener: () => void): () => void;
  snapshot(): RenewalView;
  /** The browser's prompt: signs in with `key`; a wrong one keeps the prompt open with the reason. */
  submit(key: string): Promise<void>;
  /** The prompt's 「稍后」, ×, Esc, also while it signs in: the sign-in only reads, so it is aborted. */
  cancel(): void;
  /** 「重新登录」 after a cancelled prompt. */
  reopen(): void;
  /** The page signed in by itself (its own login dialog): every waiting request goes on. */
  reset(): void;
  /**
   * The page shows its own sign-in (the connection expired, or the user signed out): the prompt and the notice give
   * way to it, and lost logins fail at once without asking until the page signs in (reset).
   */
  standDown(): void;
};

type Deps = {
  /** The app's bridge on this page (window.polyforgeClient), any version of the Mac app or a phone app; a browser has none. */
  app(): { platform?: unknown; reauth?: unknown; workstations?: { signInAgain?: unknown } } | undefined;
  /** A browser's sign-in with the host key (POST /api/web-auth); `signal` aborts it. */
  signIn(key: string, signal: AbortSignal): Promise<void>;
  now(): number;
};

const renewals = new Set<() => void>();
/** `listener` runs each time the page has a login again: what a lost one refused can be read now. */
export function onLoginRenewed(listener: () => void) {
  renewals.add(listener);
  return () => { renewals.delete(listener); };
}

type SignInAgain = (options: { reload: false }) => Promise<unknown>;
type Reauth = () => Promise<boolean>;

export function loginRenewal({ app, signIn, now }: Deps): LoginRenewal {
  const listeners = new Set<() => void>();
  let view: RenewalView = { declined: false };
  let waiting: PromiseWithResolvers<void>[] = [];
  let pending: Promise<void> | undefined;
  /** The prompt's sign-in under way. */
  let signing: AbortController | undefined;
  let appFailure: { at: number; message: string } | undefined;
  let renewedAt = -Infinity;
  let signedOut = false;

  const show = (next: RenewalView) => {
    view = next;
    for (const listener of [...listeners]) listener();
  };
  const settle = (failure?: Error) => {
    const done = waiting;
    waiting = [];
    for (const wait of done) {
      if (failure) wait.reject(failure);
      else wait.resolve();
    }
  };
  const signedIn = () => {
    renewedAt = now();
    for (const listener of renewals) listener();
  };
  const renewed = () => {
    appFailure = undefined;
    show({ declined: false });
    settle();
    signedIn();
  };

  /** The Mac app (signInAgain without reloading) or a phone app's shell (reauth, Android and iPhone alike); a failure is kept for appRetryMs. */
  async function viaApp(signInAgain: () => Promise<unknown>, failed: (result: unknown) => string) {
    let result: unknown;
    try { result = await signInAgain(); } catch (error) { result = { ok: false, message: errorText(error) }; }
    if (result === true || record(result).ok === true) return signedIn();
    appFailure = { at: now(), message: failed(result) };
    throw new Error(appFailure.message);
  }
  const macReason = (result: unknown) => {
    const { message } = record(result);
    return renewalText.macFailed(typeof message === 'string' && message.trim() ? message.trim() : '请在 设置 › 主机 › 此主机 检查这台主机的密钥。');
  };

  return {
    renew() {
      if (now() - renewedAt < freshMs) return Promise.resolve();
      const bridge = app();
      const workstations = bridge?.workstations;
      const shell = typeof bridge?.reauth === 'function' ? (bridge.reauth as Reauth).bind(bridge)
        : typeof workstations?.signInAgain === 'function' ? () => (workstations.signInAgain as SignInAgain).call(workstations, { reload: false })
          : undefined;
      if (shell) {
        if (appFailure && now() - appFailure.at < appRetryMs) return Promise.reject(new Error(appFailure.message));
        pending ??= viaApp(shell, typeof bridge?.reauth === 'function' ? () => renewalText.shellFailed : macReason)
          .finally(() => { pending = undefined; });
        return pending;
      }
      if (view.declined || signedOut) return Promise.reject(new Error(renewalText.declined));
      const wait = Promise.withResolvers<void>();
      waiting.push(wait);
      if (!view.prompt) show({ ...view, prompt: { busy: false } });
      return wait.promise;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => view,
    async submit(key) {
      if (!view.prompt || view.prompt.busy) return;
      const attempt = new AbortController();
      signing = attempt;
      show({ ...view, prompt: { busy: true } });
      try {
        await signIn(key, attempt.signal);
      } catch (error) {
        if (view.prompt && !attempt.signal.aborted) {
          show({ ...view, prompt: { busy: false, error: record(error).status === 401 ? renewalText.wrongKey : errorText(error) } });
        }
        return;
      } finally {
        if (signing === attempt) signing = undefined;
      }
      // Cancelled after the host answered: the requests already failed with the cancel.
      if (!attempt.signal.aborted) renewed();
    },
    cancel() {
      if (!view.prompt) return;
      signing?.abort();
      show({ declined: true });
      settle(new Error(renewalText.declined));
    },
    reopen() {
      if (!view.prompt) show({ ...view, prompt: { busy: false } });
    },
    reset() {
      signedOut = false;
      if (view.declined || view.prompt || waiting.length) renewed();
    },
    standDown() {
      signedOut = true;
      if (view.declined || view.prompt) show({ declined: false });
      settle(new Error(renewalText.declined));
    },
  };
}

type Relogin = () => Promise<void>;
let pageRelogin: Relogin | undefined;
/** browser-transport.ts: the page's renewal, for fetchWithLogin. */
export function setPageRelogin(relogin: Relogin | undefined) {
  pageRelogin = relogin;
}

/** Rejects with the abort reason once `signal` aborts. */
function unlessAborted(promise: Promise<void>, signal: AbortSignal | null | undefined) {
  if (!signal) return promise;
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * `fetch` for a page that requests its host on its own, with the transport's rules for a lost login (pi-web.ts
 * request): a 401 that says the host did nothing (`untouched`: a GET, or a write's with `accepted: false`) waits for
 * `relogin`, then the same request goes again once. Any other 401, one for /api/web-auth (a wrong key), and a second
 * one are the answer as it came. A renewal that fails answers 401 with its reason as `error`, the host's other fields
 * kept, so the page's own 401 handling still applies. `timeoutMs` times each attempt by itself: the wait for a sign-in
 * (a browser asks for the key) does not count; `signal` aborts the wait too.
 */
export function loginFetch(send: typeof fetch, relogin: () => Relogin | undefined) {
  return async (path: string, { timeoutMs, ...init }: RequestInit & { timeoutMs?: number } = {}): Promise<Response> => {
    const attempt = () => send(path, timeoutMs === undefined ? init
      : { ...init, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
    const response = await attempt();
    const renew = relogin();
    if (response.status !== 401 || !renew || path.split('?')[0] === '/api/web-auth') return response;
    const payload = (response.headers.get('content-type') ?? '').startsWith('application/json')
      ? record(await response.clone().json().catch(() => null)) : {};
    if (!untouched((init.method ?? 'GET').toUpperCase() as Method, payload)) return response;
    await response.body?.cancel().catch(() => undefined);
    try {
      await unlessAborted(renew(), init.signal);
    } catch (error) {
      if (init.signal?.aborted) throw init.signal.reason;
      return Response.json({ ...payload, error: error instanceof Error && error.message ? error.message : payload.error }, { status: 401 });
    }
    return attempt();
  };
}

/**
 * The page's fetch for its own requests to its host (loginFetch with the page's renewal); each attempt is in the 调试
 * panel's count of the page's requests (page-debug.ts), the wait for a sign-in not.
 */
const authenticated = loginFetch(trackedFetch((input, init) => fetch(input, init)), () => pageRelogin);
export const fetchWithLogin = (path: string, init?: RequestInit & { timeoutMs?: number }) => pageFetch(path, init, authenticated);

/** The page's words for a request to its host that got no answer it could use: one sentence each, on every page. */
export const hostText = {
  /** A read without an answer: the connection failed, or its time ran out. */
  offline: '无法连接主机，请稍后重试。',
  /** A write without an answer (or with one the page cannot read): it may have taken effect. */
  unknown: '没有收到主机的回执，结果未知，请刷新核对后再操作。',
  /** A lost login the host answered without words of its own (the station's are the same). */
  expired: '主机登录已失效，请重新登录。',
  invalid: '主机返回了无效的响应。',
  failed: (status: number) => `主机请求失败（HTTP ${status}）。`,
};

/**
 * What became of a write: 'refused' — the host wrote nothing (its `outcome: 'refused'`); 'unknown' — it may have taken
 * effect (no answer, its time ran out, a proxy's 502/503/504, a 5xx or 408 without the host's reason, `outcome: 'unknown'`).
 */
export type HostOutcome = 'refused' | 'unknown';

/**
 * A request to the page's host (hostJson) without the answer it asked for; `message` is the page's sentence. `status`:
 * the HTTP status, none without an answer. `code`, `detail`: the host's fixed code and its longer words (the 「详情」
 * fold). `outcome`: a write's only. `body`: the host's JSON as it came ({} without one). `unreachable`: a read that got
 * no answer from the host service (connectionLost).
 */
export class HostError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly detail?: string;
  readonly outcome?: HostOutcome;
  readonly body: Record<string, unknown>;
  readonly unreachable: boolean;

  constructor(message: string, { status, code, detail, outcome, body = {}, cause, unreachable = false }: {
    status?: number; code?: string; detail?: string; outcome?: HostOutcome; body?: Record<string, unknown>; cause?: unknown;
    unreachable?: boolean;
  } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.outcome = outcome;
    this.body = body;
    this.unreachable = unreachable;
  }

  /** The same failure in the page's own sentence (for a refusal's code), with `detail` under it. */
  reworded(message: string, detail = this.detail): HostError {
    return new HostError(message, { status: this.status, code: this.code, detail, outcome: this.outcome, body: this.body, cause: this,
      unreachable: this.unreachable });
  }
}

/** A write that wrote nothing: hostJson's refusal, or the transport's (pi-web.ts WriteRefused). */
export const writeRefused = (error: unknown): error is Error =>
  error instanceof WriteRefused || (error instanceof HostError && error.outcome === 'refused');
/** A write that may have taken effect: hostJson's unknown outcome, or the transport's (CommandOutcomeUnknown). */
export const outcomeUnknown = (error: unknown): error is Error =>
  error instanceof CommandOutcomeUnknown || (error instanceof HostError && error.outcome === 'unknown');

/**
 * A read that got no answer from the host service: no connection, its own time ran out, or a proxy in front of the host
 * that could not reach it. The page's one connection bar says that (connection-status.ts), so the place that read shows
 * nothing of it and reads again once the connection is back (connectionRecoveries). A refusal the host answered, a lost
 * login and a write whose outcome is unknown are not this: they stay where they happened.
 */
export const connectionLost = (error: unknown): boolean =>
  error instanceof HostUnavailable || error instanceof TimedOut || (error instanceof HostError && error.unreachable);

/**
 * A page's own request outside hostJson that got no answer from the host service (no connection, a proxy's bare
 * 502/503/504): the connection bar hears it, and the read fails as connectionLost.
 */
export function unanswered(cause: unknown, detail = errorText(cause)): HostError {
  pageRequests.down(detail);
  return new HostError(hostText.offline, { cause, unreachable: true });
}
/** The host service answered such a request. */
export const answered = () => pageRequests.up();

/** A failure's sentence for the place that met it: none when it is the connection bar's (connectionLost). */
export const placeError = (error: unknown): string => connectionLost(error) ? '' : errorText(error);

export type HostJsonInit = {
  method?: Method;
  /** Sent as JSON. */
  body?: unknown;
  /** Aborts the request and its wait for a sign-in: it rejects with the abort's reason, as fetch does. */
  signal?: AbortSignal;
  /** Each attempt's own time (loginFetch); none unless given. */
  timeoutMs?: number;
  /** A write's request ID (`idempotency-key`, README「Request IDs」). */
  requestId?: string;
};

const nonempty = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;

/**
 * The pages' JSON request to their host through `send` (fetchWithLogin: a lost login renews once): the page's own
 * login, no redirect, no cache. Answers the host's JSON object; anything else is a HostError. A 401 says the host's
 * words — after a renewal that failed, the renewal's reason; the caller's abort rejects with its reason. `link` hears
 * whether the host service answered (the page's connection bar).
 */
export function hostJsonFrom(send: (path: string, init: RequestInit & { timeoutMs?: number }) => Promise<Response>,
  link?: Pick<ConnectionLink, 'down' | 'up'>) {
  return async (path: string, { method = 'GET', body, signal, timeoutMs, requestId }: HostJsonInit = {}): Promise<Record<string, unknown>> => {
    const write = method !== 'GET';
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (requestId) headers['idempotency-key'] = requestId;
    let response: Response;
    try {
      response = await send(path, { method, headers, credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal, timeoutMs,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      link?.down(errorText(cause));
      throw write ? new HostError(hostText.unknown, { outcome: 'unknown', cause }) : new HostError(hostText.offline, { cause, unreachable: true });
    }
    const { status } = response;
    const parsed: unknown = await response.json().catch(() => undefined);
    const data = isRecord(parsed) ? parsed : undefined;
    if (response.ok) {
      if (data) return data;
      throw write ? new HostError(hostText.unknown, { status, outcome: 'unknown' }) : new HostError(hostText.invalid, { status });
    }
    const said = nonempty(data?.error)?.slice(0, 2000);
    const fields = { status, code: nonempty(data?.code), detail: nonempty(data?.detail), body: data ?? {} };
    // A proxy that could not reach the host service: a read may go again; a write may have reached it.
    if (!said && (status === 502 || status === 503 || status === 504)) {
      link?.down(hostUnavailableText(status));
      throw write ? new HostError(hostText.unknown, { ...fields, outcome: 'unknown' })
        : new HostError(hostUnavailableText(status), { ...fields, unreachable: true });
    }
    link?.up();
    const outcome = !write ? undefined : data?.outcome === 'refused' ? 'refused'
      : data?.outcome === 'unknown' || status === 408 || (status >= 500 && !said) ? 'unknown' : undefined;
    throw new HostError(said ?? (status === 401 ? hostText.expired : hostText.failed(status)), { ...fields, outcome });
  };
}

/** The pages' own requests' `request` link (request-links.ts), made at their first failure. */
let pageLink: RequestReporter | undefined;
const pageRequests: Pick<ConnectionLink, 'down' | 'up'> = {
  down(detail) {
    pageLink ??= requestReporter(() => fetchWithLogin('/api/web-auth', { credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      timeoutMs: probeTimeoutMs }).then(response => {
      void response.body?.cancel().catch(() => undefined);
      const answered = response.status < 502 || response.status > 504;
      if (answered) requestAnswered();
      return answered;
    }, () => false));
    pageLink.down(detail ?? '');
  },
  up: () => requestAnswered(),
};

/** The page's JSON request to its own host (hostJsonFrom with fetchWithLogin); the connection bar hears whether it answered. */
export const hostJson = hostJsonFrom(fetchWithLogin, pageRequests);

/** Scene operations have already been expanded by the contract client and are not in production OPS. */
export async function sceneRequest({ face, method, path, body, signal }: CallRequest): Promise<unknown> {
  if (face !== 'http') throw new TypeError('页面只支持 HTTP 操作。');
  const headers = new Headers();
  if (body !== undefined) headers.set('content-type', 'application/json');
  if (method !== 'GET') headers.set('idempotency-key', randomUuid());
  const response = await authenticated(path, { method, signal, headers, body: JSON.stringify(body),
    credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
  const value: unknown = await response.json();
  if (!response.ok) throw new HttpError(nonempty(record(value).error) ?? hostText.failed(response.status), response.status, record(value));
  return value;
}
