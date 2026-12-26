import { hostJson } from '@polyforge/ui/kit/browser';
import type { AccountAction, Harness, HarnessAccounts, HarnessQuota, QuotaAction, SignInAction, SignInStatus } from '@polyforge/contract';

const path = (harness: Harness) => `/api/settings/accounts/${harness}`;

export const readAccounts = (harness: Harness, signal?: AbortSignal) =>
  hostJson(path(harness), { signal }) as Promise<HarnessAccounts>;

export const readSignIn = (harness: Harness, id: string, signal?: AbortSignal) =>
  hostJson(`${path(harness)}/sign-in?${new URLSearchParams({ id })}`, { signal }) as Promise<SignInStatus>;

/** A sign-out and an account's own action answer with the accounts, every other one with the sign-in. */
export const updateSignIn = (harness: Harness, body: SignInAction | AccountAction) =>
  hostJson(`${path(harness)}/sign-in`, { method: 'POST', body }) as Promise<SignInStatus | HarnessAccounts>;

/** What the host keeps; reading it asks the harness nothing. */
export const readQuota = (harness: Harness, signal?: AbortSignal) =>
  hostJson(`${path(harness)}/quota`, { signal }) as Promise<HarnessQuota>;

export const updateQuota = (harness: Harness, body: QuotaAction) =>
  hostJson(`${path(harness)}/quota`, { method: 'POST', body }) as Promise<HarnessQuota>;
