import { request, type AccountStatus, type LoginAction, type LoginState } from './account-client.ts';

export type AgyAccountStatus = AccountStatus;
export type AgyLoginStatus = { id: string; state: LoginState; output: string };

/** Same-version host answers are projected directly as their contract types. */
export const readAgyAccount = (signal?: AbortSignal) =>
  request('/api/settings/agy-account', signal) as Promise<AgyAccountStatus>;

export const readAgyLogin = (id: string, signal?: AbortSignal) =>
  request(`/api/settings/agy-login?${new URLSearchParams({ id })}`, signal) as Promise<AgyLoginStatus>;

export const updateAgyLogin = (body: LoginAction, signal?: AbortSignal) =>
  request('/api/settings/agy-login', signal, body) as Promise<AgyLoginStatus>;

export const logoutAgy = (signal?: AbortSignal) =>
  request('/api/settings/agy-login', signal, { action: 'logout' }) as Promise<AgyAccountStatus>;
