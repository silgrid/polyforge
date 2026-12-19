import { hostJson } from '@polyforge/ui/kit/browser';

export type AccountStatus = { available: boolean; loggedIn: boolean | null; reason?: string };
export type LoginState = 'running' | 'done' | 'failed' | 'cancelled';
export type LoginAction = { action: 'start' } | { action: 'input'; id: string; input: string } | { action: 'cancel'; id: string };
export type AccountLoginStatus = { id: string; state: LoginState; output: string };

export const request = (path: string, signal?: AbortSignal, body?: LoginAction | { action: 'logout' }) =>
  hostJson(path, { signal, ...(body ? { method: 'POST', body } : {}) });
