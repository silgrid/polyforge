export type AccountState = 'signed-in' | 'signed-out' | 'unavailable' | 'unknown';
export type AccountCredential = 'login' | 'api-key' | 'other';

export const firstAccount = 'default';
export const gatewayAccount = 'gateway';
export type AccountAbility = 'enable' | 'rename' | 'sign-out' | 'remove';

export type AccountEntry = {
  id: string;
  state: AccountState;
  credential?: AccountCredential;
  detail?: string;
  organization?: string;
  reason?: string;
  name?: string;
  inUse?: true;
  can?: AccountAbility[];
};
export type AccountGateway = { id: typeof gatewayAccount; name: string; manual?: true; inUse?: true; can: AccountAbility[] };
export type HarnessAccounts = { accounts: AccountEntry[]; gateway?: AccountGateway };

export type SignInWay = 'link' | 'code' | 'key';
export type SignInStatus = {
  id: string;
  way?: SignInWay;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  message: string;
  link?: string;
  code?: string;
  input?: true;
};
export type SignInAction = { action: 'start'; account?: string; way?: SignInWay } | { action: 'input'; id: string; input: string }
  | { action: 'cancel'; id: string } | { action: 'sign-out'; account?: string };
export type AccountAction = { action: 'add'; name: string } | { action: 'rename'; account: string; name: string }
  | { action: 'enable'; account: string } | { action: 'remove'; account: string };
