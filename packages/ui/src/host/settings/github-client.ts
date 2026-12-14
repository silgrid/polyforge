// The page's side of /api/settings/github (packages/host/src/github.ts): the host's gh, its github.com login and the
// one install or login in progress. These shapes are the route's answers as the page reads them (github.ts builds them
// from its own state), kept in step by desktop/test/github-auth.spec.ts, which runs the page against the real route.
import { hostJson } from '@polyforge/ui/kit/browser';

/**
 * GitHub's device-code page, which the login's 「打开 github.com/login/device」 opens; the host's own answer names the
 * same address. Keep in step with packages/host/src/github.ts deviceUrl and the desktop's githubDeviceUrl (the page
 * bundle imports neither).
 */
export const githubDeviceUrl = 'https://github.com/login/device';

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

/**
 * The route's own answer, as the page reads it. The job's device code is kept only while it is GitHub's own: the code
 * matches GitHub's format and the answer links the host's own githubDeviceUrl — a code the owner would type into some
 * other page is not shown.
 */
export function readGitHubStatus(value: unknown): GitHubStatus {
  const status = value as GitHubStatus;
  const job = status.job;
  if (!job?.code) return status;
  const shown = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(job.code) && (job as { url?: string }).url === githubDeviceUrl;
  return shown ? status : { ...status, job: { ...job, code: undefined, expiresInMs: undefined } };
}

/**
 * A refused action is a HostError: the host's sentence, gh's own words as its `detail`, and the host's `localOnly`: a
 * local-only logout is offered.
 */
async function request(path: string, body?: GitHubAction, signal?: AbortSignal): Promise<GitHubStatus> {
  return readGitHubStatus(await hostJson(path, { signal, ...(body ? { method: 'POST', body } : {}) }));
}

/** The status; `fresh` asks GitHub again instead of the host's last answer (kept 30 s). */
export function readGitHub(fresh = false, signal?: AbortSignal): Promise<GitHubStatus> {
  return request(fresh ? '/api/settings/github?fresh=1' : '/api/settings/github', undefined, signal);
}

export function changeGitHub(action: GitHubAction): Promise<GitHubStatus> {
  return request('/api/settings/github', action);
}
