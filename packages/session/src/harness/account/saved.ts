// The accounts of a harness that keeps several on this host, in the host's state: their names by id, and the one picked.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { firstAccount } from '@polyforge/contract';
import { write } from '@polyforge/kernel';

/** `picked`: an id of `names`; none while the harness runs on its own configuration. */
export type SavedAccounts = { names: Record<string, string>; picked?: string | undefined };

const fileOf = (state: string) => join(state, 'harness-accounts.json');
const load = (state: string): Record<string, SavedAccounts | undefined> =>
  existsSync(fileOf(state)) ? JSON.parse(readFileSync(fileOf(state), 'utf8')) : {};

export function savedAccounts(state: string, harness: string): SavedAccounts {
  const saved = load(state)[harness];
  return { ...saved, names: { [firstAccount]: '默认账号', ...saved?.names } };
}

export function saveAccounts(state: string, harness: string, accounts: SavedAccounts): void {
  write(fileOf(state), Buffer.from(`${JSON.stringify({ ...load(state), [harness]: accounts })}\n`), 0o600);
}
