// 设置 → 常规 → 对外访问: the host's Tailscale private mode through its route GET/POST /api/host/remote (the station's
// host-remote route). The shapes are that route's; the Bundle ships the service alone, so the two are kept in step by hand
// and by the tests on each side. Read once connected, polled while a state is on its way to another.
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithLogin } from '../host-login.ts';

export type RemoteState = 'unsupported' | 'off' | 'installing' | 'starting' | 'waiting-login' | 'waiting-approval' | 'waiting-https'
  | 'connected' | 'needs-reauth' | 'error';
/** The install, update, login or serve under way: `step` and `download` while a release comes down. */
export type RemoteJob = {
  kind: 'install' | 'update' | 'login' | 'serve';
  step?: string;
  download?: { received: number; total?: number };
  version?: string;
  elapsedMs?: number;
};
export type HostRemote = {
  state: RemoteState;
  enabled: boolean;
  /** The Tailscale machine name: the default (`polyforge`, `polyforge-<machine>`) until the first login. */
  hostname: string;
  /** D2: every tailnet member may reach the host, not only the host's own Tailscale login. */
  allowTailnet: boolean;
  /** `https://<host>.<tailnet>.ts.net`; kept, with `login`, while off after 「关闭」 (cleared by 退出登录). */
  address?: string;
  login?: string;
  keyExpiry?: string;
  /** The link the owner opens: Tailscale's login (waiting-login) or its HTTPS-enable page (waiting-https). */
  authUrl?: string;
  /** The admin console, for a tailnet that approves devices (waiting-approval); none on a custom login server. */
  adminUrl?: string;
  job?: RemoteJob;
  installed?: string;
  latest?: string;
  /** Below this version an update is required. */
  minimum?: string;
  reason?: string;
  detail?: string;
};
export type RemoteAction = { action: 'enable'; hostname: string } | { action: 'access'; allowTailnet: boolean }
  | { action: 'disable' | 'logout' | 'relogin' | 'cancel' | 'update' };

export const hostRemotePath = '/api/host/remote';
const pollMs = 1500;
const states = new Set<string>(['unsupported', 'off', 'installing', 'starting', 'waiting-login', 'waiting-approval', 'waiting-https',
  'connected', 'needs-reauth', 'error']);
const jobKinds = new Set<string>(['install', 'update', 'login', 'serve']);
/** States on their way to another: the page reads again until one settles. */
const moving = new Set<RemoteState>(['installing', 'starting', 'waiting-login', 'waiting-approval', 'waiting-https']);

/** The host's Tailscale machine name (a DNS label): what tailscale up --hostname takes. */
export const hostnamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const hostnameRule = '主机名只能用小写字母、数字和 -，1–63 个字符，不能以 - 开头或结尾。';

// Why the route answered a state or refused an action, by its fixed code. Only these sentences reach the page; the host's
// own words (the end of tailscale's output) are the detail.
const outdated = '主机镜像版本过旧，不支持对外访问。请更新主机镜像后再试。';
const reasons: Record<string, string> = {
  // unsupported
  'not-supervised': '此主机不由 Bundle 引导程序运行，不能在应用内开启对外访问。',
  'launcher-outdated': outdated,
  'invalid-command': outdated,
  // needs-reauth
  'key-expired': '这台主机的 Tailscale 登录已过期。重新登录后地址不变；也可以在 Tailscale 管理台关闭这台设备的 key 过期。',
  'logged-out': '这台主机已退出 Tailscale 登录，或已在管理台被移除。重新登录即可恢复。',
  // error
  'download-failed': '无法从 pkgs.tailscale.com 下载 Tailscale。请检查主机网络后重试。',
  'verify-failed': '下载的 Tailscale 未通过签名或校验和核对，已丢弃。请稍后重试。',
  'install-failed': '未能在主机上安装 Tailscale。请重试；仍失败时复制详情反馈。',
  'daemon-failed': 'Tailscale 未能运行或登录（后台进程退出，或 tailscale up 失败）。请重试；仍失败时复制详情反馈。',
  'login-timeout': '等待 Tailscale 登录超时。请重试，并在链接打开后尽快完成登录。',
  'serve-failed': '未能把此主机发布到 tailnet。请重试；仍失败时复制详情反馈。',
  'update-failed': '新版本没有及时就绪，已退回之前的版本，仍在运行。',
  // the Bundle launcher's own
  'tailscale-not-installed': 'Tailscale 还没有安装，打开对外访问时会先安装。',
  'tailscale-hostname-invalid': `主机名无效：${hostnameRule}`,
  'tailscale-start-failed': 'Tailscale 后台进程未能启动。请重试；仍失败时复制详情反馈。',
  'tailscale-not-ready': 'Tailscale 后台进程没有及时就绪。请稍后重试。',
  'tailscale-update-failed': '新版本没有及时就绪，已退回之前的版本，仍在运行。',
  'operation-in-progress': '主机正在进行另一项操作，请稍后再试。',
  'operation-failed': 'Tailscale 操作出错。请重试；仍失败时复制详情反馈。',
  // the route's refusals
  'no-job': '没有正在进行的操作可以取消，状态已刷新。',
  'logout-failed': '未能退出 Tailscale 登录，没有做任何更改。请查看详情后重试。',
  // the station's own word on the launcher, as for the built-in AIHub
  'supervisor-stopping': '主机正在停止，请稍后再试。',
  'supervisor-unavailable': '无法连接主机的引导程序，请稍后刷新。',
  'supervisor-timeout': '主机的引导程序没有及时回应，请稍后刷新。',
  'supervisor-response-invalid': '主机的引导程序回答无效，请稍后刷新。',
};

/** The page's sentence for a code; an unknown one is named. */
export function remoteReason(code: string): string {
  return reasons[code] ?? `对外访问操作未完成（${code}）。`;
}

/** A refusal in the page's sentence for its code, the host's words as the detail. */
export class RemoteError extends Error {
  readonly code?: string;
  readonly detail?: string;
  constructor(message: string, code?: string, detail?: string) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

/** Numeric dotted versions (1.104.7): negative when a is older than b. */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] || 0) - (right[index] || 0);
    if (difference) return difference;
  }
  return 0;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
const version = (value: unknown) => typeof value === 'string' && /^\d+(?:\.\d+){1,3}$/.test(value) ? value : undefined;

/** An address the page may link to: `https:` (the address also `http:`, the route's test serve), no credentials. */
function link(value: unknown, schemes: readonly string[]) {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    return schemes.includes(url.protocol) && !url.username && !url.password ? value : undefined;
  } catch {
    return undefined;
  }
}

function jobOf(value: unknown): RemoteJob | undefined {
  const job = object(value);
  if (!job || !jobKinds.has(job.kind as string)) return;
  const download = object(job.download);
  const received = count(download?.received);
  return {
    kind: job.kind as RemoteJob['kind'], ...(text(job.step) ? { step: job.step as string } : {}),
    ...(received !== undefined ? { download: { received, ...(count(download?.total) ? { total: count(download?.total) } : {}) } } : {}),
    ...(version(job.version) ? { version: job.version as string } : {}),
    ...(count(job.elapsedMs) !== undefined ? { elapsedMs: count(job.elapsedMs) } : {}),
  };
}

/** The route's answer, field by field; throws when it is not one. */
export function hostRemoteOf(value: unknown): HostRemote {
  const row = object(value);
  if (!row || typeof row.state !== 'string' || !states.has(row.state)) throw new Error('主机返回了无法识别的对外访问状态。');
  const job = jobOf(row.job);
  const optional = {
    address: link(row.address, ['https:', 'http:']), login: text(row.login), keyExpiry: text(row.keyExpiry),
    authUrl: link(row.authUrl, ['https:']), adminUrl: link(row.adminUrl, ['https:']),
    installed: version(row.installed), latest: version(row.latest), minimum: version(row.minimum), reason: text(row.reason), detail: text(row.detail),
  };
  return {
    state: row.state as RemoteState, enabled: row.enabled === true, hostname: text(row.hostname) ?? '', allowTailnet: row.allowTailnet === true,
    ...Object.fromEntries(Object.entries(optional).filter(([, field]) => field !== undefined)), ...(job ? { job } : {}),
  };
}

async function request(init: RequestInit = {}): Promise<HostRemote> {
  let response: Response;
  try {
    response = await fetchWithLogin(hostRemotePath, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', ...init });
  } catch (failure) {
    if (failure instanceof DOMException && failure.name === 'AbortError') throw failure;
    throw new RemoteError('无法连接主机，请重试。');
  }
  const body = object(await response.json().catch(() => undefined));
  if (!response.ok || !body) {
    const code = text(body?.code);
    const said = text(body?.error);
    const message = code ? remoteReason(code) : said ?? `主机请求失败（HTTP ${response.status}）。`;
    const detail = [said !== message ? said : undefined, text(body?.detail)].filter(Boolean).join('\n');
    throw new RemoteError(message, code, detail || undefined);
  }
  return hostRemoteOf(body);
}

export const readHostRemote = (signal?: AbortSignal) => request({ signal });

export const changeHostRemote = (action: RemoteAction) => request({ method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify(action) });

/** Whether the page waits on the host: a state on its way to another, or an install, update, login or serve under way. */
export const remoteMoving = (remote: HostRemote) => moving.has(remote.state) || Boolean(remote.job);

export type HostRemoteRead = {
  data?: HostRemote;
  loading: boolean;
  /** Why the route could not be read. */
  error?: RemoteError;
  /** A poll failed; the page keeps the last answer and tries again. */
  pollFailed: boolean;
  refresh: () => Promise<void>;
  /** Applies an action; rejects with the refusal in the page's words. */
  change: (action: RemoteAction) => Promise<void>;
};

/** 对外访问 as the settings page shows it: read once connected, polled while it moves. */
export function useHostRemote(connected: boolean): HostRemoteRead {
  const [data, setData] = useState<HostRemote>();
  const [loading, setLoading] = useState(connected);
  const [error, setError] = useState<RemoteError>();
  const [pollFailed, setPollFailed] = useState(false);
  // Each read that answered or failed: the next poll is timed from it.
  const [round, setRound] = useState(0);
  const abort = useRef<AbortController>(undefined);

  const read = useCallback(async (poll: boolean) => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    if (!poll) setLoading(true);
    try {
      const next = await readHostRemote(controller.signal);
      if (controller.signal.aborted) return;
      setData(next);
      setError(undefined);
      setPollFailed(false);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (poll) setPollFailed(true);
      else {
        setData(undefined);
        setError(failure instanceof RemoteError ? failure : new RemoteError('无法读取对外访问状态。'));
      }
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
        setRound(count => count + 1);
      }
    }
  }, []);
  const refresh = useCallback(() => read(false), [read]);

  useEffect(() => {
    if (connected) void refresh();
    return () => abort.current?.abort();
  }, [connected, refresh]);

  const busy = Boolean(data && remoteMoving(data));
  useEffect(() => {
    if (!busy || !connected) return;
    const timer = setTimeout(() => void read(true), pollMs);
    return () => clearTimeout(timer);
  }, [busy, connected, round, read]);

  const change = useCallback(async (action: RemoteAction) => {
    try {
      const next = await changeHostRemote(action);
      // A read sent before the action would answer the state before it.
      abort.current?.abort();
      setData(next);
      setError(undefined);
      setPollFailed(false);
      setLoading(false);
      setRound(count => count + 1);
    } catch (failure) {
      void read(true);
      throw failure;
    }
  }, [read]);

  return { data, loading, error, pollFailed, refresh, change };
}
