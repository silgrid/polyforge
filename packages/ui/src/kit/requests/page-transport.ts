// The page transport : the workstation connection's own HTTP mechanics — the login
// cookie or the browser session, a lost login renewed once, the request's own time, the page's request link and the
// tracked fetch — under the typed calls (contract's PageClient), which name every route.
import { pageFetch } from './page-fetch.ts';
import { hostUnavailableText, untouched, type Method } from '../http-outcome.ts';
import { HttpError, HostUnavailable, pageAuth, randomUuid, record, TimedOut } from '@polyforge/contract';
import type { Config } from '@polyforge/contract';
import { PageClient } from '@polyforge/contract';
import { probeTimeoutMs, requestAnswered, requestReporter, type RequestReporter } from '../request-links.ts';
import { trackedFetch } from '../page-debug.ts';

const string = (value: unknown) => typeof value === 'string' ? value : '';
const errorDetail = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Signs the page's host in again after a lost login (renderer/host-login.ts); a rejection's message is why it could
 * not, and becomes the request's lost-login error.
 */
export type Relogin = () => Promise<void>;

/** The request's own time: `signal` stops it beside its timeout (a timeout starts with each attempt). */
const deadlineOf = (signal: AbortSignal | undefined, timeoutMs: number | undefined): () => AbortSignal =>
  () => signal ? (timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]))
    : AbortSignal.timeout(timeoutMs ?? 25_000);

/**
 * The page's transport to one host: every request same-origin or with the host's own login cookie, no redirect, no
 * cache, its attempts counted in the 调试 panel (page-debug.ts) and its losses on the request link (request-links.ts).
 * The typed calls (contract's PageClient) send through `request` below.
 */
export class PageTransport extends PageClient {
  private readonly lifetime = new AbortController();
  private cookie = '';
  device = false;
  readonly origin: string;
  private readonly mode: boolean | 'browser';
  private readonly fetchImpl: typeof fetch;
  private readonly relogin?: Relogin;
  // Its `request` link of the connection bar (request-links.ts): down while requests get no answer.
  private link?: RequestReporter;

  constructor(origin: string, mode: boolean | 'browser' = false, fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis), relogin?: Relogin) {
    super(({ method, path, body, signal, timeoutMs, stream, key }) =>
      this.request(path, method as Method, body, deadlineOf(signal, timeoutMs), stream, false, key));
    this.origin = origin;
    this.mode = mode;
    // Each attempt is in the 调试 panel's count of the page's requests (page-debug.ts), up to its answer's headers.
    this.fetchImpl = trackedFetch(fetchImpl);
    this.relogin = relogin;
  }

  close() {
    this.lifetime.abort();
    this.cookie = '';
    this.link?.dispose();
    this.link = undefined;
  }

  /** No answer: the request link goes down; its probe asks the host something cheap, so an idle page notices the way back. */
  private unanswered(detail: string) {
    if (this.lifetime.signal.aborted) return;
    this.link ??= requestReporter(() => this.request(pageAuth.read.path, 'GET', undefined, () => AbortSignal.timeout(probeTimeoutMs))
      .then(response => { void response.body?.cancel(); return true; }, () => false));
    this.link.down(detail);
  }

  /**
   * `deadline` gives each attempt its signal (a timeout starts with the attempt): a lost login renews once (`relogin`)
   * and the request goes again when the 401 says the host did nothing (`untouched`); the time spent signing in again
   * (a browser asks for the key) does not count. Never for /api/web-auth itself, whose 401 is a wrong key.
   * A write carries its request ID (`key`, README「Request IDs」), the same on its repeat after a new login.
   */
  private async request(path: string, method: Method, body: unknown, deadline: () => AbortSignal, stream = false, renewed = false,
    key = method === 'GET' ? undefined : randomUuid()): Promise<Response> {
    const signal = deadline();
    const headers = new Headers({ accept: stream ? 'text/event-stream' : 'application/json' });
    if (this.cookie) headers.set('cookie', this.cookie);
    if (body !== undefined) headers.set('content-type', 'application/json');
    if (method === 'POST' && (path === '/api/workspaces/register' || path === '/api/workspaces/deregister' ||
        path.startsWith('/api/workspaces/folder'))) {
      headers.set('origin', this.origin);
    }
    if (key !== undefined) headers.set('idempotency-key', key);
    let response: Response;
    try {
      response = await pageFetch(path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        cache: 'no-store', redirect: 'error', credentials: this.mode ? 'same-origin' : 'omit',
        ...(this.mode === 'browser' ? { mode: 'same-origin' } : {}),
        signal: AbortSignal.any([signal, this.lifetime.signal]),
      }, (url, init) => this.fetchImpl(this.origin + url, init));
    } catch (error) {
      if (this.lifetime.signal.aborted) throw new Error('主机已断开。');
      // The caller's own abort is not the network; the request's own timeout may be.
      if (signal.aborted && (signal.reason as Error | undefined)?.name !== 'TimeoutError') throw new Error('主机请求超时或已取消。');
      this.unanswered(errorDetail(error));
      if (signal.aborted) throw new TimedOut('主机请求超时或已取消。', { cause: error });
      throw new HostUnavailable('主机无响应，请检查地址、证书和代理；若已发送命令，先查看会话状态。', { cause: error });
    }
    const unavailable = (response.status === 502 || response.status === 503 || response.status === 504) &&
      !(response.headers.get('content-type') ?? '').startsWith('application/json');
    if (!unavailable) requestAnswered();
    const contentType = response.headers.get('content-type') ?? '';
    if (response.ok && contentType.startsWith(stream ? 'text/event-stream' : 'application/json')) return response;
    const result = contentType.startsWith('application/json') ? record(await response.json().catch(() => null)) : {};
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401) {
      const lost = new HttpError('主机认证失败或已过期，请重新连接。', 401, result);
      if (renewed || !this.relogin || path === '/api/web-auth' || !untouched(method, result)) throw lost;
      await this.renew(lost);
      return this.request(path, method, body, deadline, stream, true, key);
    }
    // Only a login attempt is rate-limited; another 429 (a stream's watch or terminal limit) reads as the host's text.
    if (response.status === 429 && path === '/api/web-auth') {
      const retry = response.headers.get('retry-after') ?? '';
      throw new Error(`主机限制了认证尝试。${/^\d+$/.test(retry) ? `请在 ${retry} 秒后重试。` : '请稍后重试。'}`);
    }
    if (response.ok) throw new Error('主机返回了无法识别的内容。');
    // The host service answers every failure as JSON with its reason (station.ts); a 502/503/504 without one is a proxy
    // in front of it (Caddy, tailscale serve) that could not reach it: the host restarting, or the network.
    if ((response.status === 502 || response.status === 503 || response.status === 504) && !string(result.error).trim()) {
      const text = hostUnavailableText(response.status);
      this.unanswered(text);
      throw new HostUnavailable(text);
    }
    const detail = string(result.error).slice(0, 2000) || (response.status === 403 ? '请检查主机允许的 Host 与访问设置。' : '');
    throw new HttpError(`主机请求失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`, response.status, result);
  }

  /** Waits for the new login; a failed one is the request's lost login, with the reason. */
  private async renew(lost: HttpError) {
    const closed = Promise.withResolvers<never>();
    const onClose = () => closed.reject(new Error('主机已断开。'));
    this.lifetime.signal.addEventListener('abort', onClose, { once: true });
    try {
      await Promise.race([this.relogin!(), closed.promise]);
    } catch (error) {
      if (this.lifetime.signal.aborted) throw new Error('主机已断开。');
      throw new HttpError(error instanceof Error && error.message ? error.message : lost.message, 401, lost.payload);
    } finally { this.lifetime.signal.removeEventListener('abort', onClose); }
  }

  private async browserAuth() {
    if (this.mode !== 'browser') throw new Error('此认证操作仅适用于浏览器。');
    const status = await this.json(pageAuth.read, { timeoutMs: 15_000 });
    if (typeof status.enabled !== 'boolean' || typeof status.authenticated !== 'boolean') {
      throw new Error('主机未返回有效的认证状态。');
    }
    this.device = Boolean(status.device && typeof status.device === 'object');
    return { enabled: status.enabled, authenticated: status.authenticated };
  }

  async hasBrowserSession() {
    return (await this.browserAuth()).authenticated;
  }

  async signOutBrowser() {
    if (this.mode !== 'browser') throw new Error('此认证操作仅适用于浏览器。');
    const result = await this.json(pageAuth.signOut, { timeoutMs: 15_000 });
    if (result.ok !== true) throw new Error('退出主机登录失败。');
  }

  async authenticate(config: Config) {
    if (config.auth === 'cookie') {
      const response = await this.request(pageAuth.signIn.path, 'POST', { password: config.password },
        deadlineOf(undefined, 15_000));
      if (record(await response.json()).ok !== true) throw new Error('主机 Cookie 登录未成功。');
      if (!this.mode) {
        const cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0])
          .find(value => /^pi_web_session=[A-Za-z0-9_.%-]+$/.test(value));
        if (!cookie) throw new Error('主机未返回会话 Cookie。');
        this.cookie = cookie;
      }
    }
    if (this.mode === 'browser') {
      // Workstation's 'none' mode sends no credentials and reuses the browser session.
      const status = await this.browserAuth();
      if (!status.authenticated || (config.auth === 'cookie' && !status.enabled)) {
        throw new Error('主机认证失败或已过期，请重新连接。');
      }
      return;
    }
    const status = await this.json(pageAuth.read);
    this.device = Boolean(status.device && typeof status.device === 'object');
    if (typeof status.enabled !== 'boolean' || status.authenticated !== true || (config.auth !== 'none' && !status.enabled)) {
      throw new Error('认证方式不匹配或主机未通过认证。');
    }
    if (config.auth === 'none' && status.enabled) throw new Error('该主机要求认证，请用 Cookie 登录。');
  }
}
