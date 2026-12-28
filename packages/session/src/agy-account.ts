// What an Antigravity of this host runs on: the account picked in 设置 › Harness. Each further account signs in in an app
// data directory of its own beside the default one; the conversations and the settings in there are links to the default's,
// so a session goes on under any of them.
import { mkdirSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { firstAccount } from '@polyforge/contract';
import { savedAccounts } from './harness/account/saved.ts';

const sharedDirs = ['conversations', 'brain'];
const sharedFiles = ['conversation_summaries.db', 'settings.json'];

const dataDir = (id: string) => `polyforge-${id}`;

/** Makes the directory of a new account; everything not shared is agy's to make. */
export function createAgyAccountDir(id: string): void {
  const root = join(homedir(), '.gemini'), own = join(root, dataDir(id)), shared = join(root, 'antigravity-cli');
  mkdirSync(own, { recursive: true, mode: 0o700 });
  for (const name of sharedDirs) mkdirSync(join(shared, name), { recursive: true, mode: 0o700 });
  // A link to a file not there yet: what is written through it later is the default directory's.
  for (const name of [...sharedDirs, ...sharedFiles]) symlinkSync(join(shared, name), join(own, name));
}

/** What goes before the subcommand to run it on this account. agy does not document the option (seen in 1.6.1 and 1.6.4). */
export const agyAccountArgs = (id: string): string[] => id === firstAccount ? [] : ['--app_data_dir', dataDir(id)];

/** Read at every launch: the account in use now, the default one until another is picked. `state`: the host's state directory. */
export function agyAccount(state: string): { key: string; name: string; args: string[] } {
  const { names, picked = firstAccount } = savedAccounts(state, 'antigravity');
  return { key: picked, name: names[picked]!, args: agyAccountArgs(picked) };
}
