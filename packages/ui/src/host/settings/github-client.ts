import { hostJson } from '@polyforge/ui/kit/browser';

/** Must equal packages/host/src/github.ts deviceUrl. */
export const githubDeviceUrl = 'https://github.com/login/device';

export type GitHubGh =
  | { state: 'missing' }
  | { state: 'ready'; version: string }
  | { state: 'outdated'; version: string; minimum: string }
  | { state: 'broken'; error: string };
export type GitHubAccount =
  | { state: 'signed-in'; login: string; scopes: string[]; git: boolean }
  | { state: 'signed-out' }
  | { state: 'error'; login?: string; error: string; git?: boolean };
export type GitHubStep = 'resolve' | 'download' | 'verify' | 'extract' | 'check' | 'start' | 'authorize' | 'configure';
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
export type GitHubStatus = { gh: GitHubGh; location: string; configDir: string; account?: GitHubAccount; job?: GitHubJob; issue?: string };
export type GitHubAction = { action: 'install' | 'login' | 'cancel' | 'setup-git' } | { action: 'logout'; revoke?: false };

/** A code that is not GitHub's own is not shown: the owner would type it into some other page. */
export function readGitHubStatus(value: unknown): GitHubStatus {
  const status = value as GitHubStatus;
  const job = status.job;
  if (!job?.code) return status;
  const shown = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(job.code) && (job as { url?: string }).url === githubDeviceUrl;
  return shown ? status : { ...status, job: { ...job, code: undefined, expiresInMs: undefined } };
}

async function request(path: string, body?: GitHubAction, signal?: AbortSignal): Promise<GitHubStatus> {
  return readGitHubStatus(await hostJson(path, { signal, ...(body ? { method: 'POST', body } : {}) }));
}

export function readGitHub(fresh = false, signal?: AbortSignal): Promise<GitHubStatus> {
  return request(fresh ? '/api/settings/github?fresh=1' : '/api/settings/github', undefined, signal);
}

export function changeGitHub(action: GitHubAction): Promise<GitHubStatus> {
  return request('/api/settings/github', action);
}
