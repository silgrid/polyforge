import { fetchWithLogin } from './host-login.ts';

export type ClaudeAccountStatus = {
  available: boolean;
  loggedIn: boolean | null;
  authMethod?: string;
  reason?: string;
};

export type ClaudeLoginStatus = {
  id: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  output: string;
};

type LoginAction = { action: 'start' } | { action: 'input'; id: string; input: string } | { action: 'cancel'; id: string };

async function request(path: string, signal?: AbortSignal, body?: LoginAction): Promise<Record<string, unknown>> {
  const response = await fetchWithLogin(path, {
    method: body ? 'POST' : 'GET',
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal,
  });
  const data: unknown = await response.json().catch(() => null);
  const record = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {};
  if (!response.ok) throw new Error(typeof record.error === 'string' ? record.error : `主机请求失败（HTTP ${response.status}）。`);
  return record;
}

export async function readClaudeAccount(signal?: AbortSignal): Promise<ClaudeAccountStatus> {
  const { available, loggedIn, authMethod, reason } = await request('/api/settings/claude-account', signal);
  if (typeof available !== 'boolean' || (loggedIn !== null && typeof loggedIn !== 'boolean')) throw new Error('主机未返回 Claude 登录状态。');
  return {
    available,
    loggedIn,
    ...(typeof authMethod === 'string' ? { authMethod } : {}),
    ...(typeof reason === 'string' ? { reason } : {}),
  };
}

function loginStatus({ id, state, output }: Record<string, unknown>): ClaudeLoginStatus {
  if (typeof id !== 'string' || typeof output !== 'string' ||
      (state !== 'running' && state !== 'done' && state !== 'failed' && state !== 'cancelled')) {
    throw new Error('主机未返回 Claude 原生登录终端状态。');
  }
  return { id, state, output };
}

export async function readClaudeLogin(id: string, signal?: AbortSignal): Promise<ClaudeLoginStatus> {
  const query = new URLSearchParams({ id });
  return loginStatus(await request(`/api/settings/claude-login?${query}`, signal));
}

export async function updateClaudeLogin(body: LoginAction, signal?: AbortSignal): Promise<ClaudeLoginStatus> {
  return loginStatus(await request('/api/settings/claude-login', signal, body));
}
