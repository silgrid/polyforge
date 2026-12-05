// The page's side of /api/settings/git-identity (workstation/service/git-identity.ts): this host's default git
// identity, the per-remote rules the page manages and the includes written by hand. The Bundle ships only the service
// directory, so these shapes are kept in step with git-identity.ts by hand and by client/test/git-identity.spec.ts,
// which runs the page against the real route.
import { fetchWithLogin } from '../host-login.ts';

export type GitIdentityGit = { state: 'ready'; version: string; hasconfig: boolean } | { state: 'missing'; error: string };
export type GitIdentityRule = { id: string; remote: string; name?: string; email?: string; patterns: string[] };
export type GitIdentityManual = { path: string; conditions: string[]; name?: string; email?: string; unreadable?: true };
export type GitIdentityStatus = {
  git: GitIdentityGit;
  file: string;
  managedDir: string;
  default: { name?: string; email?: string };
  rules: GitIdentityRule[];
  manual: GitIdentityManual[];
  issue?: string;
};
export type GitIdentityAction =
  | { action: 'default'; name: string; email: string }
  | { action: 'add'; remote: string; name?: string; email: string }
  | { action: 'update'; id: string; remote: string; name?: string; email: string }
  | { action: 'remove'; id: string };

const route = '/api/settings/git-identity';
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');
const invalid = () => new Error('主机返回了无效的 Git 身份状态。');
/** name and email when they are non-empty strings. */
const user = (value: Record<string, unknown>) => ({ ...(text(value.name) && { name: value.name }), ...(text(value.email) && { email: value.email }) });

function readGit(value: unknown): GitIdentityGit {
  const git = object(value);
  if (git?.state === 'ready' && text(git.version) && typeof git.hasconfig === 'boolean') return { state: 'ready', version: git.version, hasconfig: git.hasconfig };
  if (git?.state === 'missing' && text(git.error)) return { state: 'missing', error: git.error };
  throw invalid();
}

export function readGitIdentityStatus(value: unknown): GitIdentityStatus {
  const status = object(value);
  const defaults = object(status?.default);
  if (!status || !defaults || !text(status.file) || !text(status.managedDir) || !Array.isArray(status.rules) || !Array.isArray(status.manual)) throw invalid();
  const rules = status.rules.map((entry): GitIdentityRule => {
    const rule = object(entry);
    if (!rule || !text(rule.id) || typeof rule.remote !== 'string' || !strings(rule.patterns)) throw invalid();
    return { id: rule.id, remote: rule.remote, patterns: rule.patterns, ...user(rule) };
  });
  const manual = status.manual.map((entry): GitIdentityManual => {
    const include = object(entry);
    if (!include || !text(include.path) || !strings(include.conditions)) throw invalid();
    return { path: include.path, conditions: include.conditions, ...user(include), ...(include.unreadable === true && { unreadable: true }) };
  });
  return { git: readGit(status.git), file: status.file, managedDir: status.managedDir, default: user(defaults), rules, manual,
    ...(text(status.issue) && { issue: status.issue }) };
}

async function request(body?: GitIdentityAction, signal?: AbortSignal): Promise<GitIdentityStatus> {
  let response: Response;
  try {
    response = await fetchWithLogin(route, {
      method: body ? 'POST' : 'GET', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  } catch (failure) {
    if (failure instanceof DOMException && failure.name === 'AbortError') throw failure;
    throw new Error('无法连接主机，请重试。');
  }
  const data = object(await response.json().catch(() => undefined));
  if (!response.ok) throw new Error(text(data?.error) ? data.error : `主机请求失败（HTTP ${response.status}）。`);
  return readGitIdentityStatus(data);
}

export function readGitIdentity(signal?: AbortSignal): Promise<GitIdentityStatus> {
  return request(undefined, signal);
}

export function changeGitIdentity(action: GitIdentityAction): Promise<GitIdentityStatus> {
  return request(action);
}

/** An include's condition for the page: a hasconfig remote pattern as the pattern, `''` as 「总是」, others as written. */
export function conditionText(condition: string): string {
  if (condition === '') return '总是';
  const remote = /^hasconfig:remote\.\*\.url:(.*)$/.exec(condition);
  return remote ? `远程地址 ${remote[1]}` : condition;
}
