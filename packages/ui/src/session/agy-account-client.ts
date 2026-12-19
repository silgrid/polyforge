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

const request = (path: string, signal?: AbortSignal, body?: LoginAction | { action: 'logout' }) =>
  hostJson(path, { signal, ...(body ? { method: 'POST', body } : {}) });

/** Same-version host answers are projected directly as their contract types. */
export const readAgyAccount = (signal?: AbortSignal) =>
  request('/api/settings/agy-account', signal) as Promise<AgyAccountStatus>;

export const readAgyLogin = (id: string, signal?: AbortSignal) =>
  request(`/api/settings/agy-login?${new URLSearchParams({ id })}`, signal) as Promise<AgyLoginStatus>;

export const updateAgyLogin = (body: LoginAction, signal?: AbortSignal) =>
  request('/api/settings/agy-login', signal, body) as Promise<AgyLoginStatus>;

export const logoutAgy = (signal?: AbortSignal) =>
  request('/api/settings/agy-login', signal, { action: 'logout' }) as Promise<AgyAccountStatus>;
