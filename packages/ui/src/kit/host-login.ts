import { probeTimeoutMs, requestAnswered, requestReporter } from './request-links.ts';
import type { RequestReporter } from './request-links.ts';
import type { ConnectionLink } from './connection-status.ts';
import { CommandOutcomeUnknown, errorText, HostUnavailable, TimedOut, WriteRefused } from '@polyforge/contract';
import { hostUnavailableText, untouched } from './http-outcome.ts';
import type { Method } from './http-outcome.ts';
import { HttpError } from './requests/page-client.ts';
import { trackedFetch } from './page-debug.ts';
import type { PhoneAppBridge } from './page-bridge.ts';
import { pageFetch } from './requests/page-fetch.ts';
import { isRecord, randomUuid, record, type CallRequest } from '@polyforge/contract';

export const renewalText = {
  title: '登录已过期，请重新输入主机密钥',
  declined: '登录已过期，请重新输入主机密钥。',
  wrongKey: '主机密钥不正确，请重新输入。',
  pairAgain: '或在主机「对外访问 → 手机」里点「添加手机」重新生成配对码，用它重新登录。',
  macFailed: (reason: string) => `登录已过期，自动重新登录未成功：${reason}`,
  shellFailed: '登录已过期，App 未能重新登录主机。',
};

/** Each refused device login counts towards the host's login limit (8 a minute per origin). */
const appRetryMs = 60_000;
const freshMs = 5_000;

type RenewalView = {
  prompt?: { busy: boolean; error?: string };
  declined: boolean;
};

export type LoginRenewal = {
  renew(): Promise<void>;
  subscribe(listener: () => void): () => void;
  snapshot(): RenewalView;
  submit(key: string): Promise<void>;
  cancel(): void;
  reopen(): void;
  reset(): void;
  standDown(): void;
};

type SignInAgain = (options: { reload: false }) => Promise<{ ok: true } | { ok: false; message: string }>;

type Deps = {
  app(): Pick<Partial<PhoneAppBridge>, 'platform' | 'reauth'> & { workstations?: { signInAgain?: SignInAgain } } | undefined;
  signIn(key: string, signal: AbortSignal): Promise<void>;
  now(): number;
};

const renewals = new Set<() => void>();
export function onLoginRenewed(listener: () => void) {
  renewals.add(listener);
  return () => { renewals.delete(listener); };
}

export function loginRenewal({ app, signIn, now }: Deps): LoginRenewal {
  const listeners = new Set<() => void>();
  let view: RenewalView = { declined: false };
  let waiting: PromiseWithResolvers<void>[] = [];
  let pending: Promise<void> | undefined;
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
      const shell = bridge?.reauth?.bind(bridge) ?? workstations?.signInAgain?.bind(workstations, { reload: false });
      if (shell) {
        if (appFailure && now() - appFailure.at < appRetryMs) return Promise.reject(new Error(appFailure.message));
        pending ??= viaApp(shell, bridge?.reauth ? () => renewalText.shellFailed : macReason)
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
export function setPageRelogin(relogin: Relogin | undefined) {
  pageRelogin = relogin;
}

function unlessAborted(promise: Promise<void>, signal: AbortSignal | null | undefined) {
  if (!signal) return promise;
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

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

const authenticated = loginFetch(trackedFetch((input, init) => fetch(input, init)), () => pageRelogin);
export const fetchWithLogin = (path: string, init?: RequestInit & { timeoutMs?: number }) => pageFetch(path, init, authenticated);

export const hostText = {
  offline: '无法连接主机，请稍后重试。',
  /** Also for an answer the page cannot read: the write may have taken effect. */
  unknown: '没有收到主机的回执，结果未知，请刷新核对后再操作。',
  expired: '主机登录已失效，请重新登录。',
  invalid: '主机返回了无效的响应。',
  failed: (status: number) => `主机请求失败（HTTP ${status}）。`,
};

export type HostOutcome = 'refused' | 'unknown';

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

  reworded(message: string, detail = this.detail): HostError {
    return new HostError(message, { status: this.status, code: this.code, detail, outcome: this.outcome, body: this.body, cause: this,
      unreachable: this.unreachable });
  }
}

export const writeRefused = (error: unknown): error is Error =>
  error instanceof WriteRefused || (error instanceof HostError && error.outcome === 'refused');
export const outcomeUnknown = (error: unknown): error is Error =>
  error instanceof CommandOutcomeUnknown || (error instanceof HostError && error.outcome === 'unknown');

export const failedText = (what: string, error: unknown): string =>
  outcomeUnknown(error) ? error.message : `${what}：${errorText(error)}`;

export const connectionLost = (error: unknown): boolean =>
  error instanceof HostUnavailable || error instanceof TimedOut || (error instanceof HostError && error.unreachable);

export function unanswered(cause: unknown, detail = errorText(cause)): HostError {
  pageRequests.down(detail);
  return new HostError(hostText.offline, { cause, unreachable: true });
}
export const answered = () => pageRequests.up();

export const placeError = (error: unknown): string => connectionLost(error) ? '' : errorText(error);

export type HostJsonInit = {
  method?: Method;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  requestId?: string;
};

const nonempty = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;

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

export const hostJson = hostJsonFrom(fetchWithLogin, pageRequests);

export async function sceneRequest({ face, method, path, body, signal }: CallRequest): Promise<unknown> {
  if (face !== 'http') throw new TypeError('页面只支持 HTTP 操作。');
  const headers = new Headers();
  if (body !== undefined) headers.set('content-type', 'application/json');
  if (method !== 'GET') headers.set('idempotency-key', randomUuid());
  const lost = (cause: unknown, detail?: string) => {
    const read = unanswered(cause, detail);
    return method === 'GET' ? read : new HostError(hostText.unknown, { outcome: 'unknown', cause });
  };
  const response = await authenticated(path, { method, signal, headers, body: JSON.stringify(body),
    credentials: 'same-origin', redirect: 'error', cache: 'no-store' })
    .catch((cause: unknown) => { throw signal?.aborted ? cause : lost(cause); });
  const { status } = response;
  const value: unknown = await response.json().catch((cause: unknown) => { if (response.ok) throw cause; });
  const said = nonempty(record(value).error);
  if (!said && (status === 502 || status === 503 || status === 504)) throw lost(undefined, hostUnavailableText(status));
  if (!response.ok) throw new HttpError(said ?? hostText.failed(status), status, record(value));
  return value;
}
