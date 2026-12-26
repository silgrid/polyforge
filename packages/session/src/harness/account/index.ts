// The one entry to the harness accounts: each harness by its provider, handed in. The rest of the package and the
// station use nothing else of this directory, but for saved.ts, which a launch reads.
import type { HarnessAccounts, SignInStatus } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import type { Data } from '../../errors.ts';
import { defaultSignInTimeoutMs, HarnessAccountService, type AccountProvider, type AccountsChanged } from './sign-in.ts';

export { accountProviders } from './providers.ts';
export { maxSignInRequestBytes } from './sign-in.ts';
export type { AccountProvider, SeveralAccounts, SignInReport, SignInRun } from './sign-in.ts';

/** `ownerActive`: whether the login that started a sign-in still holds; the sign-in ends with it. */
export function createHarnessAccounts(providers: Readonly<Record<string, AccountProvider>>, ownerActive: (token: string) => boolean,
  signInTimeoutMs = defaultSignInTimeoutMs) {
  const listeners = new Set<(harness: string, ...change: Parameters<AccountsChanged>) => void>();
  const services = new Map(Object.entries(providers).map(([harness, provider]) =>
    [harness, new HarnessAccountService(provider, ownerActive, signInTimeoutMs,
      (...change) => { for (const listener of listeners) listener(harness, ...change); })]));
  const of = (harness: string) => {
    const service = services.get(harness);
    if (!service) throw failure(404, '此 Harness 没有账户。');
    return service;
  };
  return {
    list: async (harness: string): Promise<HarnessAccounts> => of(harness).accounts(),
    signIn: (harness: string, owner: string, id: unknown): SignInStatus => of(harness).get(owner, id),
    act: async (harness: string, owner: string, body: Data): Promise<SignInStatus | HarnessAccounts> => of(harness).action(owner, body),
    /** Calls `listener` with a harness and what changed of its accounts (AccountsChanged). */
    onChanged(listener: (harness: string, ...change: Parameters<AccountsChanged>) => void) { listeners.add(listener); },
    /** Whether a sign-in is under way: it holds off maintenance. */
    get busy() { return [...services.values()].some(service => service.busy); },
    revokeInactive() { for (const service of services.values()) service.revokeInactive(); },
    close: () => Promise.all([...services.values()].map(service => service.close())).then(() => {}),
  };
}
