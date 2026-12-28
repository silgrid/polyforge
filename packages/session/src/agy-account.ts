import { mkdirSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { firstAccount } from '@polyforge/contract';
import { savedAccounts } from './harness/account/saved.ts';

const sharedDirs = ['conversations', 'brain'];
const sharedFiles = ['conversation_summaries.db', 'settings.json'];

const dataDir = (id: string) => `polyforge-${id}`;

export function createAgyAccountDir(id: string): void {
  const root = join(homedir(), '.gemini'), own = join(root, dataDir(id)), shared = join(root, 'antigravity-cli');
  mkdirSync(own, { recursive: true, mode: 0o700 });
  for (const name of sharedDirs) mkdirSync(join(shared, name), { recursive: true, mode: 0o700 });
  for (const name of [...sharedDirs, ...sharedFiles]) symlinkSync(join(shared, name), join(own, name));
}

/** agy does not document this option (seen in 1.6.1 and 1.6.4). */
export const agyAccountArgs = (id: string): string[] => id === firstAccount ? [] : ['--app_data_dir', dataDir(id)];

export function agyAccount(state: string): { key: string; name: string; args: string[] } {
  const { names, picked = firstAccount } = savedAccounts(state, 'antigravity');
  return { key: picked, name: names[picked]!, args: agyAccountArgs(picked) };
}
