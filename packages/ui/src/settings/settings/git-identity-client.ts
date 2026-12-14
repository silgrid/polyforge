// The page's side of /api/settings/git-identity (packages/host/src/git-identity.ts): this host's default git
// identity, the per-remote rules the page manages and the includes written by hand. The Bundle ships only the service
// directory, so these shapes are kept in step with git-identity.ts by hand and by desktop/test/git-identity.spec.ts,
// which runs the page against the real route.
import { hostJson } from '../../kit/host-login.ts';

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

async function request(body?: GitIdentityAction, signal?: AbortSignal): Promise<GitIdentityStatus> {
  return await hostJson(route, { method: body ? 'POST' : 'GET', body, signal }) as GitIdentityStatus;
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
