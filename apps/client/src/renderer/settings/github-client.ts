// The page's side of /api/settings/github (workstation/service/github.ts): the host's gh, its github.com login and the
// one install or login in progress. These shapes are the route's answers as the page reads them (github.ts builds them
// from its own state), kept in step by client/test/github-auth.spec.ts, which runs the page against the real route.
import { githubDeviceUrl } from '../../shared/client-app-bridge.ts';
import { fetchWithLogin } from '../host-login.ts';

export type GitHubGh =
  | { state: 'missing' }
  | { state: 'ready'; version: string }
  | { state: 'outdated'; version: string; minimum: string }
  | { state: 'broken'; error: string };
/** `git`: git's HTTPS credentials for github.com come from gh. */
export type GitHubAccount =
  | { state: 'signed-in'; login: string; scopes: string[]; git: boolean }
  | { state: 'signed-out' }
  | { state: 'error'; login?: string; error: string; git?: boolean };
export type GitHubStep = 'resolve' | 'download' | 'verify' | 'extract' | 'check' | 'start' | 'authorize' | 'configure';
/** An install or login: `elapsedMs` since it started (until it ended); `code` while GitHub waits for the owner (on githubDeviceUrl). */
export type GitHubJob = {
  id: string;
  kind: 'install' | 'login';
  state: 'running' | 'done' | 'failed' | 'cancelled';
  step: GitHubStep;
  elapsedMs: number;
  version?: string;
  download?: { received: number; total?: number };
  code?: string;
  expiresInMs?: number;
  error?: string;
  detail?: string;
};
/** `issue`: why this host cannot install gh or log in (an outdated image, an unsupported platform). */
export type GitHubStatus = { gh: GitHubGh; location: string; configDir: string; account?: GitHubAccount; job?: GitHubJob; issue?: string };
export type GitHubAction = { action: 'install' | 'login' | 'cancel' | 'setup-git' } | { action: 'logout'; revoke?: false };

/** A refused action: the host's sentence, gh's own words under 「详情」, and whether a local-only logout is offered. */
export class GitHubActionError extends Error {
  readonly detail?: string;
  readonly localOnly: boolean;
  constructor(message: string, detail?: string, localOnly = false) {
    super(message);
    this.detail = detail;
    this.localOnly = localOnly;
  }
}

const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const invalid = () => new Error('主机返回了无效的 GitHub 状态。');
const jobKinds = new Set(['install', 'login']);
const jobStates = new Set(['running', 'done', 'failed', 'cancelled']);
const steps = new Set(['resolve', 'download', 'verify', 'extract', 'check', 'start', 'authorize', 'configure']);

function readGh(value: unknown): GitHubGh {
  const gh = object(value);
  if (gh?.state === 'missing') return { state: 'missing' };
  if (gh?.state === 'ready' && text(gh.version)) return { state: 'ready', version: gh.version };
  if (gh?.state === 'outdated' && text(gh.version) && text(gh.minimum)) return { state: 'outdated', version: gh.version, minimum: gh.minimum };
  if (gh?.state === 'broken' && text(gh.error)) return { state: 'broken', error: gh.error };
  throw invalid();
}

function readAccount(value: unknown): GitHubAccount | undefined {
  if (value === undefined) return;
  const account = object(value);
  if (account?.state === 'signed-out') return { state: 'signed-out' };
  if (account?.state === 'signed-in' && text(account.login) && Array.isArray(account.scopes) && account.scopes.every(text) &&
      typeof account.git === 'boolean') {
    return { state: 'signed-in', login: account.login, scopes: account.scopes, git: account.git };
  }
  if (account?.state === 'error' && text(account.error)) {
    return { state: 'error', error: account.error, ...(text(account.login) && { login: account.login }),
      ...(typeof account.git === 'boolean' && { git: account.git }) };
  }
  throw invalid();
}

function readJob(value: unknown): GitHubJob | undefined {
  if (value === undefined) return;
  const job = object(value);
  if (!job || !text(job.id) || !jobKinds.has(job.kind as string) || !jobStates.has(job.state as string) || !steps.has(job.step as string) ||
      !count(job.elapsedMs)) throw invalid();
  const download = object(job.download);
  if (job.download !== undefined && (!download || !count(download.received) || (download.total !== undefined && !count(download.total)))) throw invalid();
  // The code is shown only with GitHub's own device page.
  const code = text(job.code) && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(job.code) && job.url === githubDeviceUrl ? job.code : undefined;
  return {
    id: job.id, kind: job.kind as GitHubJob['kind'], state: job.state as GitHubJob['state'], step: job.step as GitHubStep, elapsedMs: job.elapsedMs,
    ...(text(job.version) && { version: job.version }),
    ...(download && { download: { received: download.received as number, ...(count(download.total) && { total: download.total }) } }),
    ...(code && { code, ...(count(job.expiresInMs) && { expiresInMs: job.expiresInMs }) }),
    ...(text(job.error) && { error: job.error }),
    ...(text(job.detail) && { detail: job.detail }),
  };
}

export function readGitHubStatus(value: unknown): GitHubStatus {
  const status = object(value);
  if (!status || !text(status.location) || !text(status.configDir)) throw invalid();
  const account = readAccount(status.account);
  const job = readJob(status.job);
  return { gh: readGh(status.gh), location: status.location, configDir: status.configDir,
    ...(account && { account }), ...(job && { job }), ...(text(status.issue) && { issue: status.issue }) };
}

async function request(path: string, body?: GitHubAction, signal?: AbortSignal): Promise<GitHubStatus> {
  let response: Response;
  try {
    response = await fetchWithLogin(path, {
      method: body ? 'POST' : 'GET', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  } catch (failure) {
    if (failure instanceof DOMException && failure.name === 'AbortError') throw failure;
    throw new GitHubActionError('无法连接主机，请重试。');
  }
  const data = object(await response.json().catch(() => undefined));
  if (!response.ok) {
    throw new GitHubActionError(text(data?.error) ? data.error : `主机请求失败（HTTP ${response.status}）。`,
      text(data?.detail) ? data.detail : undefined, data?.localOnly === true);
  }
  return readGitHubStatus(data);
}

/** The status; `fresh` asks GitHub again instead of the host's last answer (kept 30 s). */
export function readGitHub(fresh = false, signal?: AbortSignal): Promise<GitHubStatus> {
  return request(fresh ? '/api/settings/github?fresh=1' : '/api/settings/github', undefined, signal);
}

export function changeGitHub(action: GitHubAction): Promise<GitHubStatus> {
  return request('/api/settings/github', action);
}
