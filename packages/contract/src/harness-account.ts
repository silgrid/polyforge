// The accounts of a harness and a sign-in to one, as GET /api/settings/accounts/{harness} and its /sign-in answer them.
// No credential, code or command output is ever part of them.

export type AccountState = 'signed-in' | 'signed-out' | 'unavailable' | 'unknown';
/** How the account is signed in, never how its use is paid for. */
export type AccountCredential = 'login' | 'api-key' | 'other';

export type AccountEntry = {
  id: string;
  state: AccountState;
  credential?: AccountCredential;
  /** The harness's own word for how it is signed in, shown beside its name. */
  detail?: string;
  /** Why the state is `unavailable` or `unknown`. */
  reason?: string;
};
export type HarnessAccounts = { accounts: AccountEntry[] };

export type SignInStatus = {
  id: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  message: string;
  /** The harness's official page to open. */
  link?: string;
  /** What to type on that page. */
  code?: string;
  /** Whether the user pastes a text here now. */
  input?: true;
};
export type SignInAction = { action: 'start' } | { action: 'input'; id: string; input: string } | { action: 'cancel'; id: string }
  | { action: 'sign-out' };
