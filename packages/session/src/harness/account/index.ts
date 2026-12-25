// The one entry to the harness accounts: each harness by its provider, handed in. The rest of the package and the
// station use nothing else of this directory.
import type { HarnessAccounts, SignInStatus } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import type { Data } from '../../errors.ts';
import { defaultSignInTimeoutMs, HarnessAccountService, type AccountProvider } from './sign-in.ts';

export { accountProviders } from './providers.ts';
export { maxSignInRequestBytes } from './sign-in.ts';
export type { AccountProvider, SignInReport, SignInRun } from './sign-in.ts';

/** `ownerActive`: whether the login that started a sign-in still holds; the sign-in ends with it. */
export function createHarnessAccounts(providers: Readonly<Record<string, AccountProvider>>, ownerActive: (token: string) => boolean,
  signInTimeoutMs = defaultSignInTimeoutMs) {
  const listeners = new Set<(harness: string, ids?: string[]) => void>();
  const services = new Map(Object.entries(providers).map(([harness, provider]) =>
    [harness, new HarnessAccountService(provider, ownerActive, signInTimeoutMs, ids => { for (const listener of listeners) listener(harness, ids); })]));
  const of = (harness: string) => {
    const service = services.get(harness);
    if (!service) throw failure(404, '此 Harness 没有账户。');
    return service;
  };
  return {
    list: async (harness: string): Promise<HarnessAccounts> => of(harness).accounts(),
    signIn: (harness: string, owner: string, id: unknown): SignInStatus => of(harness).get(owner, id),
    act: async (harness: string, owner: string, body: Data): Promise<SignInStatus | HarnessAccounts> => of(harness).action(owner, body),
    /** Calls `listener` with a harness whose accounts are signed out (`ids`), or were just signed in to or out of. */
    onChanged(listener: (harness: string, ids?: string[]) => void) { listeners.add(listener); },
    /** Whether a sign-in is under way: it holds off maintenance. */
    get busy() { return [...services.values()].some(service => service.busy); },
    revokeInactive() { for (const service of services.values()) service.revokeInactive(); },
    close: () => Promise.all([...services.values()].map(service => service.close())).then(() => {}),
  };
}
