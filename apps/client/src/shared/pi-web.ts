import { contextUsage, harnessChange, parseHarnessOptions, parseHostVersion, sessionCommands } from '@polyforge/shared';
import type { InitResult, SessionCommands, WorkspaceAddRequest, WorkspaceDeletePlan, WorkspaceFolders, WorkspaceIndex } from '@polyforge/shared';
import { AnswerLost, CommandOutcomeUnknown, HostUnavailable, TurnRefused, WriteRefused } from './contract.ts';
import { probeTimeoutMs, requestAnswered, requestReporter } from './request-links.ts';
import type { RequestReporter } from './request-links.ts';
import type { Answer, Config, Harness, HarnessInstallation, HarnessInstallations, History, HistoryNotice, HistoryTool, ImageAttachment, JobDetail, JobDispatchChange, JobDispatchResult, JobDispatchView, Lease, Message, Output, Session, SessionList } from './contract.ts';
import { trackedFetch } from './page-debug.ts';
import { jobDetail, jobDispatchResult, jobDispatchView, jobList, jobRefusal, runningCount, taskList } from './jobs-wire.ts';
import { backgroundOutput, backgroundTranscript, epochMs, historyNotice, historyTool, message, randomUuid, record, subagentWorktreeState } from './wire.ts';
import type { BackgroundOutput, BackgroundTranscript, SubagentWorktreeState } from './contract.ts';
import type { BindingResult, ProjectCandidates, WorkspaceAdded, WorkspaceBinding, WorkspaceDeleted, WorkspaceMode } from './contract.ts';
import {
  bindingResult, initResult, projectCandidates, workspaceAdded, workspaceDeleted, workspaceDeletePlan, workspaceDeregistered,
  workspaceFolders, workspaceIndex, workspaceRegistered,
} from './workspace-wire.ts';

export const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const string = (value: unknown) => typeof value === 'string' ? value : '';
// The side panel's lists: the host waits up to 65 s for a pf queue or task list on a slow link (listTimeout in
// workstation/service/work-items.ts), and the cards read pf ops status and each job's watch first (10 s each).
const listReadTimeout = 100_000;

/** `GET`/`POST /api/harnesses`: each harness's install (with why a failed one failed) and the chosen npm registry. */
function harnessSnapshot(data: Record<string, unknown>): HarnessInstallations & { kind: 'snapshot' } {
  const { harnesses } = data;
  const invalid = () => new Error('主机未返回有效的 Harness 安装状态。');
  if (!Array.isArray(harnesses)) throw invalid();
  const seen = new Set<Harness>();
  const rows = harnesses.map((item): HarnessInstallation => {
    const { id, state, version, error, detail, offerNode, updateStatus, startedAt } = record(item);
    if ((id !== 'pi' && id !== 'claude') || seen.has(id) ||
        (state !== 'missing' && state !== 'installing' && state !== 'ready' && state !== 'failed') ||
        (updateStatus !== undefined && updateStatus !== 'updating' && updateStatus !== 'updated' &&
          updateStatus !== 'up-to-date' && updateStatus !== 'failed')) throw invalid();
    seen.add(id);
    return { id, state, version: string(version).slice(0, 128) || undefined, error: string(error).slice(0, 2000) || undefined,
      detail: string(detail).slice(0, 8000) || undefined, updateStatus, ...(offerNode === true ? { offerNode: true } : {}),
      ...(epochMs(startedAt) ? { startedAt } : {}) };
  });
  const { choice, url } = record(data.registry);
  const registry = (choice === 'npmmirror' || choice === 'npmjs' || choice === 'custom') && /^https:\/\/\S{1,500}$/.test(string(url))
    ? { choice, url: string(url) } as const : undefined;
  // The Pi extensions' state; an unknown shape shows no state rather than a wrong one.
  const extensions = record(data.piExtensions);
  const reason = string(extensions.reason).slice(0, 2000);
  const piExtensions = extensions.state === 'enabled' || extensions.state === 'pending' ? { state: extensions.state } as const
    : extensions.state === 'degraded' && reason.trim() ? { state: 'degraded', reason } as const : undefined;
  const found = record(data.node);
  const job = record(found.install);
  const install = job.state === 'running' || job.state === 'done' || job.state === 'failed'
    ? { state: job.state, ...text(job, 'version', 64), ...text(job, 'error', 2000), ...text(job, 'detail', 8000) } as const : undefined;
  const node = data.node === undefined ? undefined
    : { ...text(found, 'node', 1024), ...text(found, 'version', 64), ...text(found, 'npm', 1024), ...text(found, 'error', 2000), ...(install ? { install } : {}) };
  return { kind: 'snapshot', harnesses: rows, ...(registry ? { registry } : {}), ...(piExtensions ? { piExtensions } : {}), ...(node ? { node } : {}) };
}
/** `key` of `doc` as a non-empty string of at most `max` characters, as a one-key object (none otherwise). */
const text = (doc: Record<string, unknown>, key: string, max: number) => {
  const value = string(doc[key]).slice(0, max);
  return value ? { [key]: value } : {};
};
const ids = (value: unknown) => Array.isArray(value) ? value.filter(validId) : [];

/** A steer the runtime refuses before writing anything, by the host's `reason` (adapters/types.ts DeliveryRefused). */
const deliveryRefusals: Record<string, string> = {
  // Each holds only until the running turn ends: the page sends the message then (TurnRefused).
  // Claude takes no message into a turn it started by itself.
  'claude-self-started': '这一轮由 Claude 自行发起，暂不能插话；这一轮结束后自动发送。',
  // Claude's process cannot take a steer yet (it is still starting the turn).
  'claude-steer-not-ready': 'Claude 还没准备好接收插话；这一轮结束后自动发送。',
  // Pi runs no turn while it compacts (/compact): a steer or follow-up would not be taken in.
  'pi-compacting': '正在压缩上下文；压缩结束后自动发送。',
  // The host's own refusals (host.ts deliver): the turn is at a point where nothing can be delivered into it.
  'turn-ended': '这一轮刚结束；接着作为下一条消息自动发送。',
  'turn-starting': '这一轮还在启动，暂不能插话；这一轮结束后自动发送。',
  'turn-stopping': '这一轮正在停止；停止后自动发送。',
  'turn-busy': '会话正在处理别的请求，暂不能插话；这一轮结束后自动发送。',
};

/**
 * A proxy in front of the host service (Caddy, tailscale serve) answered `status` (502/503/504) without the host's JSON:
 * it could not reach it — the host restarting, or the network. The pages' own requests say the same (host-login.ts hostJson).
 */
export const hostUnavailableText = (status: number) => `主机服务暂时连不上（HTTP ${status}，网络波动或主机正在重启），请稍后重试。`;

/** The request's own time ran out: the host may not have answered because the network is gone. */
export class TimedOut extends Error {}

class HttpError extends Error {
  readonly status: number;
  readonly payload: Record<string, unknown>;
  constructor(message: string, status: number, payload: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.payload = payload;
  }
}

const workspaceStatus: Record<number, string> = {
  400: '主机拒绝了这个请求。',
  403: '该目录不在主机根目录内，或不能登记为工作空间。',
  404: '工作空间不存在，请刷新后重试。',
  409: '目录已登记、与工作空间嵌套或状态已变化，请刷新后重试。',
  422: '有 AIHub 或项目未通过校验，未做任何更改。',
  503: '无法读取工作空间登记表。',
};

/** No answer from the host service (the connection, the request's own time, a proxy that could not reach it). */
const noAnswer = (error: unknown) => error instanceof HostUnavailable || error instanceof TimedOut;

/** A lost login: thrown as is, so the page shows its reconnect hint, never a read's or an answer's own failure. */
const expired = (error: unknown): error is HttpError => error instanceof HttpError && error.status === 401;

/**
 * Whether a 401 says the host did nothing with the request, so the same request may go again after a new login: the
 * station answers 401 from its login check before any route runs (station.ts: the token check and authorizeRequest), a
 * write's with `accepted: false`. A write's 401 without it is never sent again. The pages' own requests use the same
 * rule (renderer/host-login.ts fetchWithLogin).
 */
export const untouched = (method: Method, payload: Record<string, unknown>) => method === 'GET' || payload.accepted === false;

/** A lost login the host answered from its login check (`accepted: false`): it ran nothing of the request. */
export const refusedAtLogin = (error: unknown): error is Error => expired(error) && error.payload.accepted === false;

/**
 * A write's failure as the page reads it: the workstation's `outcome: 'refused'` wrote nothing (WriteRefused with its
 * reason). Given `unknown`, any other failure but a lost login may have taken effect (CommandOutcomeUnknown, that text).
 */
function writeFailure(error: unknown, unknown?: string): unknown {
  const refusal = error instanceof HttpError ? jobRefusal(error.payload) : undefined;
  if (refusal) return new WriteRefused(refusal);
  return unknown === undefined || expired(error) ? error : new CommandOutcomeUnknown(unknown, { cause: error });
}

/** A workspace refusal reads as the workstation's own text; a lost login keeps its reconnect hint. */
function workspaceRefusal(error: unknown) {
  if (!(error instanceof HttpError) || error.status === 401) return error;
  const detail = string(error.payload.error).slice(0, 2000);
  return new HttpError(detail || workspaceStatus[error.status] || error.message, error.status, error.payload);
}

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
/**
 * Signs the page's host in again after a lost login (renderer/host-login.ts); a rejection's message is why it could
 * not, and becomes the request's lost-login error.
 */
type Relogin = () => Promise<void>;
type Command = { type: 'prompt'; message: string; images?: ImageAttachment[]; streamingBehavior?: 'steer' | 'followUp'; editOf?: string } | { type: 'abort' | 'resume' } | ({ type: 'extension_ui_response'; id: string } & Answer);

const errorDetail = (error: unknown) => error instanceof Error ? error.message : String(error);

export class PiWeb {
  private readonly lifetime = new AbortController();
  private cookie = '';
  readonly origin: string;
  private readonly mode: boolean | 'browser';
  private readonly fetchImpl: typeof fetch;
  private readonly relogin?: Relogin;
  // Its `request` link of the connection bar (request-links.ts): down while requests get no answer.
  private link?: RequestReporter;

  constructor(origin: string, mode: boolean | 'browser' = false, fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis), relogin?: Relogin) {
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
    this.link ??= requestReporter(() => this.request('/api/web-auth', 'GET', undefined, () => AbortSignal.timeout(probeTimeoutMs))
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
    if (method === 'POST' && (path === '/api/workspaces/register' || path === '/api/workspaces/deregister')) {
      headers.set('origin', this.origin);
    }
    if (key !== undefined) headers.set('idempotency-key', key);
    let response: Response;
    try {
      response = await this.fetchImpl(this.origin + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        cache: 'no-store', redirect: 'error', credentials: this.mode ? 'same-origin' : 'omit',
        ...(this.mode === 'browser' ? { mode: 'same-origin' } : {}),
        signal: AbortSignal.any([signal, this.lifetime.signal]),
      });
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

  /** `signal` aborts it beside its timeout; `key`: a write's own request ID (else a new one). */
  private async json(path: string, method: Method = 'GET', body?: unknown, timeoutMs = 25_000, signal?: AbortSignal, key?: string) {
    const response = await this.request(path, method, body,
      () => signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs), false, false,
      method === 'GET' ? undefined : key ?? randomUuid());
    return record(await response.json());
  }

  private async browserAuth() {
    if (this.mode !== 'browser') throw new Error('此认证操作仅适用于浏览器。');
    const status = await this.json('/api/web-auth', 'GET', undefined, 15_000);
    if (typeof status.enabled !== 'boolean' || typeof status.authenticated !== 'boolean') {
      throw new Error('主机未返回有效的认证状态。');
    }
    return { enabled: status.enabled, authenticated: status.authenticated };
  }

  async hasBrowserSession() {
    return (await this.browserAuth()).authenticated;
  }

  async signOutBrowser() {
    if (this.mode !== 'browser') throw new Error('此认证操作仅适用于浏览器。');
    const result = await this.json('/api/web-auth', 'DELETE', undefined, 15_000);
    if (result.ok !== true) throw new Error('退出主机登录失败。');
  }

  async authenticate(config: Config) {
    if (config.auth === 'cookie') {
      const response = await this.request('/api/web-auth', 'POST', { password: config.password }, () => AbortSignal.timeout(15_000));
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
    const status = await this.json('/api/web-auth');
    if (typeof status.enabled !== 'boolean' || status.authenticated !== true || (config.auth !== 'none' && !status.enabled)) {
      throw new Error('认证方式不匹配或主机未通过认证。');
    }
    if (config.auth === 'none' && status.enabled) throw new Error('该主机要求认证，请用 Cookie 登录。');
  }

  async harnessInstallations(signal: AbortSignal, harness?: Harness, action?: 'update'): Promise<HarnessInstallations> {
    try {
      const response = await this.request('/api/harnesses', harness ? 'POST' : 'GET',
        harness ? { harness, ...(action && { action }) } : undefined, () => AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
      const snapshot = harnessSnapshot(record(await response.json()));
      if (harness && !snapshot.harnesses.some(row => row.id === harness)) throw new Error('主机未返回有效的 Harness 安装状态。');
      return snapshot;
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) return { kind: 'expired' };
      throw error;
    }
  }

  /** 「安装 Node.js」 (POST /api/harnesses {node:'install'}); a refusal reads as the host's reason. */
  async installHarnessNode(signal: AbortSignal): Promise<HarnessInstallations> {
    try {
      const response = await this.request('/api/harnesses', 'POST', { node: 'install' }, () => AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
      return harnessSnapshot(record(await response.json()));
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status === 401) return { kind: 'expired' };
        const reason = string(error.payload.error).slice(0, 300);
        if (reason) throw new Error(reason);
      }
      throw error;
    }
  }

  /** Chooses the npm registry the host installs and updates the harnesses from; a refusal reads as the host's reason. */
  async setHarnessRegistry(signal: AbortSignal, registry: string): Promise<HarnessInstallations> {
    try {
      const response = await this.request('/api/harnesses', 'POST', { registry }, () => AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
      return harnessSnapshot(record(await response.json()));
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status === 401) return { kind: 'expired' };
        const reason = string(error.payload.error).slice(0, 300);
        if (error.status === 400 && reason) throw new Error(reason);
      }
      throw error;
    }
  }

  async list(): Promise<SessionList> {
    const data = await this.json('/api/sessions');
    if (!Array.isArray(data.sessions)) throw new Error('主机未返回会话列表。');
    const sessions = data.sessions.map(record).filter(row => validId(row.id)).map((row): Session => ({
      id: row.id as string,
      title: string(row.name) || '未命名会话',
      cwd: string(row.cwd),
      harness: row.harness === 'pi' || row.harness === 'claude' ? row.harness : 'unknown',
      archived: row.archived === true,
      workspace: typeof row.workspace === 'string' && row.workspace ? row.workspace : null,
      general: row.general === true,
      ...(typeof row.deletedWorkspace === 'string' && row.deletedWorkspace ? { deletedWorkspace: row.deletedWorkspace.slice(0, 64) } : {}),
      ...(typeof row.modified === 'number' && Number.isFinite(row.modified) ? { modified: row.modified } : {}),
      ...(epochMs(row.lastMessageAt) ? { lastMessageAt: row.lastMessageAt } : {}),
      ...(epochMs(row.seenAt) ? { seenAt: row.seenAt } : {}),
    }));
    const defaultCwd = string(data.defaultCwd);
    const stationIssue = string(data.stationIssue).slice(0, 2000);
    return {
      sessions, running: ids(data.runningSessionIds), awaiting: ids(data.awaitingSessionIds), background: ids(data.backgroundSessionIds),
      ...(defaultCwd ? { defaultCwd } : {}), ...(stationIssue ? { stationIssue } : {}),
    };
  }

  // Workspaces (/api/workspaces…). A refusal shows the workstation's own text; for a pf failure that is pf's text.
  private async workspaceJson(path: string, method: Method = 'GET', body?: unknown, timeoutMs = 25_000, signal?: AbortSignal) {
    try { return await this.json(path, method, body, timeoutMs, signal); }
    catch (error) { throw workspaceRefusal(error); }
  }

  /** The reply of a request whose 409/422 answers carry a result, not just an error. */
  private async workspaceReply(path: string, method: Method, body: unknown, timeoutMs: number, statuses: readonly number[]) {
    try { return { status: 200, payload: await this.json(path, method, body, timeoutMs) }; }
    catch (error) {
      if (error instanceof HttpError && statuses.includes(error.status)) return { status: error.status, payload: error.payload };
      throw workspaceRefusal(error);
    }
  }

  async workspaceMode(signal?: AbortSignal): Promise<WorkspaceMode> {
    try {
      const release = await this.json('/api/version', 'GET', undefined, 15_000, signal);
      if (parseHostVersion(release.version) && parseHostVersion(release.minClient)) return 'native';
      throw new Error('主机未返回有效的原生版本声明。');
    } catch (error) {
      // Only the Kiri station's route absence counts; an intermediary's 404 does not establish host mode.
      if (error instanceof HttpError && error.status === 404 && error.payload.error === 'Not found.') return 'kiri';
      throw error;
    }
  }

  private async nativeWorkspaceWrite<T>(action: 'register' | 'deregister', path: string, read: (value: unknown) => T, unknownText: string): Promise<T> {
    try { return read(await this.workspaceJson(`/api/workspaces/${action}`, 'POST', { path }, 65_000)); }
    catch (error) {
      if (error instanceof HttpError && (error.status < 500 || error.status === 503)) throw error;
      throw new CommandOutcomeUnknown(unknownText, { cause: error });
    }
  }

  registerWorkspace(path: string) {
    return this.nativeWorkspaceWrite('register', path, workspaceRegistered, '无法确认工作空间是否已登记，请刷新后核对。');
  }

  deregisterWorkspace(path: string) {
    return this.nativeWorkspaceWrite('deregister', path, workspaceDeregistered, '无法确认工作空间是否已注销，请刷新后核对。');
  }

  async workspaces(signal?: AbortSignal): Promise<WorkspaceIndex> {
    return workspaceIndex(await this.workspaceJson('/api/workspaces', 'GET', undefined, 25_000, signal));
  }

  async workspaceFolders(signal?: AbortSignal): Promise<WorkspaceFolders> {
    return workspaceFolders(await this.workspaceJson('/api/workspaces/folders', 'GET', undefined, 25_000, signal));
  }

  /**
   * Adding checks first and writes nothing on a refusal (the workstation's own text); then it may make the folder,
   * write a mapping per Cell and run pf init once per Cell, each bounded by the service, so a lost answer is unknown.
   */
  async addWorkspace({ name, create, bindings }: WorkspaceAddRequest): Promise<WorkspaceAdded> {
    let data: Record<string, unknown>;
    try { data = await this.workspaceJson('/api/workspaces', 'POST', { name, create, bindings }, 305_000); }
    catch (error) {
      if (error instanceof HttpError) throw error;
      throw new CommandOutcomeUnknown('无法确认工作空间是否已添加，请刷新后核对。', { cause: error });
    }
    return workspaceAdded(data);
  }

  async renameWorkspace(path: string, name: string): Promise<WorkspaceIndex> {
    return workspaceIndex(await this.workspaceJson('/api/workspaces', 'PATCH', { path, name }));
  }

  /** 停用 or 启用: the registry only (pf's mappings and the folder stay). */
  async setWorkspaceDisabled(path: string, disabled: boolean): Promise<WorkspaceIndex> {
    return workspaceIndex(await this.workspaceJson('/api/workspaces', 'PATCH', { path, disabled }));
  }

  async workspaceDeletePlan(path: string, signal: AbortSignal): Promise<WorkspaceDeletePlan> {
    return workspaceDeletePlan(await this.workspaceJson(`/api/workspaces/delete?${new URLSearchParams({ path })}`, 'GET', undefined, 65_000, signal));
  }

  /**
   * Deletes a workspace for good. A refusal (the typed name, a blocker, a changed Cell, pf's own) is the workstation's
   * text; unmapping waits for each Cell's reload, so a lost answer is unknown.
   */
  async deleteWorkspace(path: string, confirmName: string, expect: Record<string, string>): Promise<WorkspaceDeleted> {
    if (await this.workspaceMode() !== 'kiri') throw new Error('原生主机只能注销工作空间。');
    let data: Record<string, unknown>;
    try { data = await this.workspaceJson('/api/workspaces/delete', 'POST', { path, confirmName, expect }, 905_000); }
    catch (error) {
      if (error instanceof HttpError) throw error;
      throw new CommandOutcomeUnknown('无法确认工作空间是否已删除，请刷新后核对。', { cause: error });
    }
    return workspaceDeleted(data);
  }

  async initWorkspace(path: string, profile: string | null): Promise<InitResult> {
    return initResult(record(await this.workspaceJson('/api/workspaces/init', 'POST', { path, profile }, 125_000)).init);
  }

  async workspaceProjects(profile: string, signal?: AbortSignal): Promise<ProjectCandidates> {
    return projectCandidates(await this.workspaceJson(`/api/workspaces/projects?${new URLSearchParams({ profile })}`, 'GET', undefined, 65_000, signal));
  }

  async bindWorkspace(input: WorkspaceBinding): Promise<BindingResult> {
    const { path, profile, projects, expectHash, release } = input;
    let reply;
    try {
      reply = await this.workspaceReply('/api/workspaces/binding', 'PUT', { path, profile, projects, expectHash, ...(release ? { release } : {}) },
        release ? 905_000 : 185_000, [409, 422]);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new Error('无法确认项目配置是否已保存，请刷新后核对。', { cause: error });
    }
    const result = bindingResult(reply.status, reply.payload);
    if (!result) throw new Error('主机返回了无效的项目配置结果。');
    return result;
  }

  async jobs(): Promise<Output<'jobs'>> {
    try {
      return jobList(await this.json('/api/polyforge/cards', 'GET', undefined, listReadTimeout));
    } catch (error) {
      // No answer is the connection bar's to say; the pane reads again once the connection is back.
      if (expired(error) || noAnswer(error)) throw error;
      return { jobs: null, reason: '无法读取工单列表，请检查连接。' };
    }
  }

  /** The side panel's running tasks: `pf task list` of every registered workspace's Cells (no workspace parameter). */
  async tasks(): Promise<Output<'tasks'>> {
    try {
      return taskList(await this.json('/api/polyforge/tasks', 'GET', undefined, listReadTimeout));
    } catch (error) {
      if (expired(error) || noAnswer(error)) throw error;
      return { tasks: null, reason: '无法读取任务列表，请检查连接。' };
    }
  }

  /** The top bar's count: one `pf ops status` on the workstation, no per-job watch. */
  async runningJobs(): Promise<number | null> {
    try {
      return runningCount(await this.json('/api/polyforge/running'));
    } catch (error) {
      if (expired(error)) throw error;
      return null;
    }
  }

  async jobDetail(wi: string, profile: string): Promise<JobDetail | null> {
    const params = new URLSearchParams({ wi, profile });
    return jobDetail(await this.json(`/api/polyforge/watch?${params}`), wi, profile);
  }

  async jobDispatch(wi: string, profile: string): Promise<JobDispatchView> {
    const view = jobDispatchView(await this.json(`/api/polyforge/override?${new URLSearchParams({ wi, profile })}`), wi);
    if (!view) throw new Error('主机返回了无效的派发设置。');
    return view;
  }

  async jobOverride(wi: string, profile: string, step: string, change: JobDispatchChange): Promise<JobDispatchResult> {
    let data: Record<string, unknown>;
    try {
      // The host gives pf override 60 s. Time out the client slightly later.
      data = await this.json('/api/polyforge/override', 'POST', { wi, profile, step, ...change }, 65_000);
    } catch (error) {
      // Only the workstation's `outcome: 'refused'` says nothing was written.
      throw writeFailure(error);
    }
    const result = jobDispatchResult(data);
    if (!result) throw new Error('无法确认派发设置是否已保存，请刷新核对。');
    return result;
  }


  /** `tail`: the rows a page holds, 1–200 as the host takes them. */
  async history(id: string, before?: string, tail = 50): Promise<History> {
    const response = before
      ? await this.json(`/api/sessions/${id}/context?tail=${tail}&before=${encodeURIComponent(before)}`)
      : await this.json(`/api/sessions/${id}?tail=${tail}`);
    const context = record(response.context);
    if ((before ? response.before !== before : response.sessionId !== id) || !Array.isArray(context.messages)) {
      throw new Error('主机未返回此会话的历史。');
    }
    const entryIds: unknown[] = Array.isArray(context.entryIds) && context.entryIds.length === context.messages.length ? context.entryIds : [];
    const messages: Message[] = [];
    const tools: HistoryTool[] = [];
    const notices: HistoryNotice[] = [];
    context.messages.forEach((item, index) => {
      const entryId = entryIds[index];
      const row = message(item);
      if (row) messages.push(validId(entryId) ? { ...row, entryId } : row);
      else if (validId(entryId)) {
        const tool = historyTool(item, entryId);
        if (tool) tools.push(tool);
        const notice = historyNotice(item, entryId);
        if (notice) notices.push(notice);
      }
    });
    const cursor = validId(context.oldestEntryId) ? context.oldestEntryId : undefined;
    if (before && context.hasMore === true && (!cursor || cursor === before)) throw new Error('主机未推进历史分页。');
    return { messages, tools, ...(notices.length ? { notices } : {}), entryIds: entryIds.filter(validId), hasMore: context.hasMore === true, before: cursor };
  }

  async create(harness: Harness, cwd: string): Promise<Session> {
    const response = await this.json('/api/agent/new', 'POST', { type: 'ensure_session', harness, cwd });
    if (response.success !== true || !validId(response.sessionId) || (harness === 'claude' && response.harness !== 'claude')) {
      throw new Error('主机未确认新会话，请刷新列表核对。');
    }
    // The list places a session by its cwd; until the next list the shell places it the same way.
    return { id: response.sessionId, harness, cwd, title: '新会话', archived: false, workspace: null, general: false };
  }

  /**
   * The draft's workflow-author session (station.ts POST /api/sessions): the same one on every call, made on the first. A
   * refusal (`outcome: 'refused'`: the draft or its workspace is gone, Pi is unavailable) made nothing.
   */
  async authorSession(draftId: string): Promise<Session> {
    let response: Record<string, unknown>;
    try {
      response = await this.json('/api/sessions', 'POST', { kind: 'workflow-author', draftId });
    } catch (error) {
      throw writeFailure(error);
    }
    if (response.success !== true || !validId(response.sessionId) || response.harness !== 'pi' || response.draftId !== draftId ||
        typeof response.cwd !== 'string' || !response.cwd.trim()) {
      throw new Error('主机未确认草稿的 AI 对话。');
    }
    return { id: response.sessionId, harness: 'pi', cwd: response.cwd, title: '工作流编辑对话', archived: false, workspace: null, general: false };
  }

  async butlerSession(cell: string, project: string): Promise<Session> {
    const rows = await this.json('/api/butler');
    const row = (Array.isArray(rows.rows) ? rows.rows : []).map(record).find(item => item.cell === cell && item.project === project);
    if (!row || !validId(row.sessionId) || typeof row.cwd !== 'string' || !row.cwd.trim()) throw new Error('主机没有这个项目的管家会话。');
    return { id: row.sessionId, harness: row.harness === 'claude' ? 'claude' : 'pi', cwd: row.cwd, title: `${project} 的管家`, archived: false,
      workspace: null, general: false };
  }

  /**
   * Deletes a session nobody used; a terminal running in its directory keeps running. The workstation refuses one with
   * messages or a run (409) and a missing one (404), with `outcome: 'refused'`: nothing was deleted.
   */
  async deleteSession(id: string): Promise<void> {
    let response: Record<string, unknown>;
    try {
      response = await this.json(`/api/sessions/${id}`, 'DELETE', undefined, 15_000);
    } catch (error) {
      throw writeFailure(error);
    }
    if (response.ok !== true || response.sessionId !== id) throw new Error('主机未确认删除会话，请刷新列表核对。');
  }

  /**
   * PATCH /api/sessions/<id> with one change — `{name}`, `{archived}` or `{seenAt}` — answering the row's new name. A
   * refusal (`outcome: 'refused'`) changed nothing and reads as the host's reason.
   */
  async updateSession(id: string, change: { name: string } | { archived: boolean } | { seenAt: number }): Promise<string> {
    let response: Record<string, unknown>;
    try {
      response = await this.json(`/api/sessions/${id}`, 'PATCH', change, 15_000);
    } catch (error) {
      throw writeFailure(error);
    }
    if (response.ok !== true || response.sessionId !== id || typeof response.name !== 'string') throw new Error('主机未确认会话的修改，请刷新列表核对。');
    return response.name;
  }

  /**
   * Deletes a session for good with its history and the harness's own session file. The host stops a running one first
   * and waits up to 10 s for it, so the request may take that long.
   */
  async deleteSessionWithHistory(id: string, removeWorktrees = false): Promise<void> {
    let response: Record<string, unknown>;
    try {
      // Removing worktrees runs git for each (pi-worktree.ts): a large checkout takes a while.
      response = removeWorktrees ? await this.json(`/api/sessions/${id}/delete?worktrees=remove`, 'POST', undefined, 180_000)
        : await this.json(`/api/sessions/${id}/delete`, 'POST', undefined, 30_000);
    } catch (error) {
      throw writeFailure(error);
    }
    if (response.ok !== true || response.sessionId !== id) throw new Error('主机未确认删除会话，请刷新列表核对。');
  }

  /** A new session holding the history before the user message of history row `entryId`. */
  async fork(id: string, entryId: string, harness: Harness): Promise<Session> {
    try {
      const response = await this.json(`/api/agent/${id}`, 'POST', { type: 'fork', entryId });
      if (response.success !== true || !validId(response.sessionId) || response.sessionId === id ||
          response.harness !== harness || typeof response.cwd !== 'string' || !response.cwd.trim()) {
        throw new Error('主机未确认新会话。');
      }
      return { id: response.sessionId, harness, cwd: response.cwd, title: '分支会话', archived: false, workspace: null, general: false };
    } catch (error) {
      if (error instanceof HttpError && error.payload.accepted === false) throw error;
      throw new CommandOutcomeUnknown('分支结果未知，请刷新会话列表核对。', { cause: error });
    }
  }

  async status(id: string): Promise<Lease> {
    const response = await this.json(`/api/agent/${id}/lease`, 'POST');
    if (response.success !== true || typeof response.running !== 'boolean') throw new Error('主机未返回会话运行状态。');
    // The lease keeps the statistics next to the usage (`usageStats`); the client reads them as one report.
    const usage = contextUsage({ ...record(response.contextUsage), stats: response.usageStats });
    const background = typeof response.background === 'number' && Number.isSafeInteger(response.background) && response.background > 0
      ? response.background : undefined;
    return { running: response.running, awaiting: response.awaitingInput === true, ...(usage ? { contextUsage: usage } : {}),
      ...(background ? { background } : {}) };
  }

  /** Pi background work by the host's task id (`BackgroundTask.detail`): `/api/sessions/<id>/background/<taskId>/…`. */
  private backgroundPath(id: string, taskId: string, part: 'output' | 'stop' | 'detach' | 'steer' | 'transcript' | 'worktree') {
    return `/api/sessions/${id}/background/${encodeURIComponent(taskId)}/${part}`;
  }

  /** At most 8 KiB of a task's log: its tail, or the bytes just before `before` (scrolling back). */
  async backgroundOutput(id: string, taskId: string, before?: number): Promise<BackgroundOutput> {
    const query = `maxBytes=8192${before === undefined ? '' : `&before=${before}`}`;
    const output = backgroundOutput(await this.json(`${this.backgroundPath(id, taskId, 'output')}?${query}`, 'GET', undefined, 15_000));
    if (!output) throw new Error('主机未返回这个任务的日志。');
    return output;
  }

  /** The host checks the task's process before it signals it; a task already ended is refused, nothing stopped. */
  async stopBackground(id: string, taskId: string): Promise<void> {
    let response: Record<string, unknown>;
    try {
      response = await this.json(this.backgroundPath(id, taskId, 'stop'), 'POST', undefined, 15_000);
    } catch (error) {
      throw writeFailure(error, '停止结果未知，请稍后查看任务状态。');
    }
    if (response.ok !== true) throw new CommandOutcomeUnknown('主机未确认停止请求，请稍后查看任务状态。');
  }

  /** Claude answers whether it moved the sub-agent; a host without the route answers a Claude session's detach 404. */
  async detachAgent(id: string, taskId: string): Promise<void> {
    let response: Record<string, unknown>;
    try {
      response = await this.json(this.backgroundPath(id, taskId, 'detach'), 'POST', undefined, 15_000);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) throw new WriteRefused('此主机版本不能转话前台运行的子 Agent，请先升级主机。');
      throw writeFailure(error, '转到后台的结果未知，没有转话。');
    }
    if (response.ok !== true) throw new CommandOutcomeUnknown('主机未确认转到后台，没有转话。');
  }

  /** The host hands the steer to the sub-agent's Pi and answers once it is queued (at most ~5 s). */
  async steerBackground(id: string, taskId: string, message: string): Promise<void> {
    let response: Record<string, unknown>;
    try {
      response = await this.json(this.backgroundPath(id, taskId, 'steer'), 'POST', { message }, 15_000);
    } catch (error) {
      throw writeFailure(error, '插话结果未知，请查看子会话记录核对。');
    }
    if (response.ok !== true || response.disposition !== 'queued') throw new CommandOutcomeUnknown('主机未确认插话，请查看子会话记录核对。');
  }

  async backgroundTranscript(id: string, taskId: string): Promise<BackgroundTranscript> {
    const transcript = backgroundTranscript(await this.json(`${this.backgroundPath(id, taskId, 'transcript')}?tail=100`, 'GET', undefined, 15_000), taskId);
    if (!transcript) throw new Error('主机未返回这个子 Agent 的会话记录。');
    return transcript;
  }

  /** The worktrees a session's sub-agents kept (`GET /api/sessions/<id>/worktrees`); a host before dev.26 has none. */
  async sessionWorktrees(id: string): Promise<SubagentWorktreeState[]> {
    let response: Record<string, unknown>;
    try { response = await this.json(`/api/sessions/${id}/worktrees`, 'GET', undefined, 30_000); }
    catch (error) {
      if (error instanceof HttpError && error.status === 404) return [];
      throw error;
    }
    const rows = Array.isArray(response.worktrees) ? response.worktrees.map(row => subagentWorktreeState(row, String(record(row).agentId))) : undefined;
    if (!rows || rows.some(row => !row)) throw new Error('主机未返回有效的子代理工作树列表。');
    return rows as SubagentWorktreeState[];
  }

  /** An isolated sub-agent's worktree as the host reads it now. */
  async subagentWorktree(id: string, taskId: string): Promise<SubagentWorktreeState> {
    const state = subagentWorktreeState(await this.json(this.backgroundPath(id, taskId, 'worktree'), 'GET', undefined, 30_000), taskId);
    if (!state) throw new Error('主机未返回这个子 Agent 的 worktree。');
    return state;
  }

  /** The host removes the kept worktree of an ended sub-agent (git may take a while on a large checkout). */
  async removeSubagentWorktree(id: string, taskId: string): Promise<SubagentWorktreeState> {
    let response: Record<string, unknown>;
    try {
      response = await this.json(this.backgroundPath(id, taskId, 'worktree'), 'POST', { action: 'remove' }, 120_000);
    } catch (error) {
      throw writeFailure(error, '移除结果未知，请稍后重新查看 worktree 状态。');
    }
    const state = response.ok === true ? subagentWorktreeState(response, taskId) : undefined;
    if (!state) throw new CommandOutcomeUnknown('主机未确认移除，请稍后重新查看 worktree 状态。');
    return state;
  }

  async harnessOptions(id: string, catalog: boolean) {
    const response = await this.json(`/api/agent/${id}`, 'POST', { type: 'get_harness_options', catalog });
    return parseHarnessOptions(response);
  }

  /** The session's commands for the 「/」 palette (host.ts commands); a host before dev.30 has no such command. */
  async sessionCommands(id: string): Promise<SessionCommands> {
    const response = await this.json(`/api/agent/${id}`, 'POST', { type: 'get_commands' });
    if (!Array.isArray(response.commands)) throw new Error('主机未返回命令列表。');
    return { commands: sessionCommands(response.commands), ...(typeof response.unavailable === 'string' && response.unavailable
      ? { unavailable: response.unavailable.slice(0, 200) } : {}) };
  }

  async configureHarness(id: string, input: unknown) {
    const change = harnessChange(input);
    if (!change) throw new Error('请选择一个有效的模型或 Effort。');
    try {
      const response = await this.json(`/api/agent/${id}`, 'POST', { type: 'set_harness_options', change });
      return parseHarnessOptions(response);
    } catch (error) {
      if (error instanceof HttpError && error.payload.accepted === false) throw error;
      throw new CommandOutcomeUnknown('选项变更结果未知，请核对当前值。', { cause: error });
    }
  }

  /** `requestId`: the command's request ID, the same when it goes again after its answer was lost (AnswerLost). */
  async command(id: string, command: Command, requestId?: string) {
    try {
      const response = await this.json(`/api/agent/${id}`, 'POST', command, 25_000, undefined, requestId);
      if (response.success !== true) throw new HttpError(string(response.error).slice(0, 2000) || '主机未确认命令。', 200, response);
    } catch (error) {
      if (command.type === 'prompt' && error instanceof HttpError && error.payload.accepted === false) {
        // The runtime refused the message before writing it, for a reason the page can name (host.ts deliver).
        const code = string(error.payload.reason);
        const reason = deliveryRefusals[code];
        if (reason) throw new TurnRefused(reason);
        // Another refusal the host names (a busy session, an edit that cannot run now) changed nothing: it reads as the
        // host's own words, not as a status.
        const words = string(error.payload.error).slice(0, 2000);
        throw code && words ? new WriteRefused(words) : error;
      }
      // A lost login that could not be renewed, refused at the host's login check: nothing ran, the command may go again.
      if (refusedAtLogin(error)) throw new WriteRefused(error.message);
      if (error instanceof HostUnavailable || error instanceof TimedOut) throw new AnswerLost('网络中断，命令结果未知。', { cause: error });
      throw new CommandOutcomeUnknown('命令结果未知，请查看会话状态。', { cause: error });
    }
  }

  /** The page's one event stream (`GET /api/stream`); its first frame names it. */
  async openStream(signal: AbortSignal) {
    const response = await this.request('/api/stream', 'GET', undefined, () => signal, true);
    if (!response.body) throw new Error('主机未返回事件流。');
    return response.body;
  }

  /** A short request on the page's event stream: watch a session, a terminal command, or close a channel. */
  async streamCommand(stream: string, action: 'watch' | 'shell' | 'close', body: Record<string, unknown>) {
    if (!validId(stream)) throw new Error('事件流标识无效。');
    const result = await this.json(`/api/stream/${stream}/${action}`, 'POST', body, 15_000);
    if (result.ok !== true) throw new Error('主机未确认事件流请求。');
  }
}
