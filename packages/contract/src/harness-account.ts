// The accounts of a harness and a sign-in to one, as GET /api/settings/accounts/{harness} and its /sign-in answer them.
// No credential, code or command output is ever part of them.

export type AccountState = 'signed-in' | 'signed-out' | 'unavailable' | 'unknown';
/** How the account is signed in, never how its use is paid for. */
export type AccountCredential = 'login' | 'api-key' | 'other';

/** The id of the harness's own account, which every harness with one has. */
export const firstAccount = 'default';
/** What the row of the harness's own configuration goes by beside the ids of the accounts. */
export const gatewayAccount = 'gateway';
/** What can be asked of a row now; the host refuses the rest. */
export type AccountAbility = 'enable' | 'rename' | 'sign-out' | 'remove';

/** The last three fields are there only where the harness keeps several accounts (`several` in harnessFacts). */
export type AccountEntry = {
  id: string;
  state: AccountState;
  credential?: AccountCredential;
  /** The harness's own word for how it is signed in, shown beside its name. */
  detail?: string;
  /** The organization it is signed in to, as the harness names it: one email can belong to several. */
  organization?: string;
  /** Why the state is `unavailable` or `unknown`. */
  reason?: string;
  name?: string;
  inUse?: true;
  can?: AccountAbility[];
};
/**
 * The harness's own configuration as it is: the third-party gateway, whose address and key are the connections' to change,
 * or, `manual`, a sign-in written in its files or in the host's environment by hand.
 */
export type AccountGateway = { id: typeof gatewayAccount; name: string; manual?: true; inUse?: true; can: AccountAbility[] };
/** In the order they were added. With `several`, exactly one row, the gateway's included, is `inUse`. */
export type HarnessAccounts = { accounts: AccountEntry[]; gateway?: AccountGateway };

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
/** `account`: the one it is for, the harness's own when absent. */
export type SignInAction = { action: 'start'; account?: string } | { action: 'input'; id: string; input: string }
  | { action: 'cancel'; id: string } | { action: 'sign-out'; account?: string };
/**
 * On the same route, where the harness keeps several accounts; each answers with the accounts after it, a new one last and
 * signed out. `enable` takes the gateway's id too and holds from each session's next message. `remove` only takes it off the list.
 */
export type AccountAction = { action: 'add'; name: string } | { action: 'rename'; account: string; name: string }
  | { action: 'enable'; account: string } | { action: 'remove'; account: string };
