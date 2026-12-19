import { hostJson } from '@polyforge/ui/kit/browser';

export type AgyAccountStatus = {
  available: boolean;
  loggedIn: boolean | null;
  reason?: string;
};

export type AgyLoginStatus = {
  id: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  output: string;
};

type LoginAction = { action: 'start' } | { action: 'input'; id: string; input: string } | { action: 'cancel'; id: string };

const request = (path: string, signal?: AbortSignal, body?: LoginAction) =>
  hostJson(path, { signal, ...(body ? { method: 'POST', body } : {}) });

export async function readAgyAccount(signal?: AbortSignal): Promise<AgyAccountStatus> {
  const { available, loggedIn, reason } = await request('/api/settings/agy-account', signal);
  if (typeof available !== 'boolean' || (loggedIn !== null && typeof loggedIn !== 'boolean')) throw new Error('主机未返回 Antigravity 登录状态。');
  return { available, loggedIn, ...(typeof reason === 'string' ? { reason } : {}) };
}

function loginStatus({ id, state, output }: Record<string, unknown>): AgyLoginStatus {
  if (typeof id !== 'string' || typeof output !== 'string' ||
      (state !== 'running' && state !== 'done' && state !== 'failed' && state !== 'cancelled')) {
    throw new Error('主机未返回 Antigravity 登录状态。');
  }
  return { id, state, output };
}

export async function readAgyLogin(id: string, signal?: AbortSignal): Promise<AgyLoginStatus> {
  return loginStatus(await request(`/api/settings/agy-login?${new URLSearchParams({ id })}`, signal));
}

export async function updateAgyLogin(body: LoginAction, signal?: AbortSignal): Promise<AgyLoginStatus> {
  return loginStatus(await request('/api/settings/agy-login', signal, body));
}
