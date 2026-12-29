import { randomUUID } from 'node:crypto';
import { mkdirSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { firstAccount } from '@polyforge/contract';
import { savedAccounts, saveAccounts, type SavedAccounts } from './harness/account/saved.ts';

const sharedDirs = ['sessions', 'archived_sessions', 'shell_snapshots', 'thread-writer-locks', 'skills', 'plugins', 'prompts', 'rules', 'memories', 'agents'];
const sharedFiles = ['config.toml', 'AGENTS.md', 'AGENTS.override.md', 'history.jsonl', 'session_index.jsonl', 'hooks.json'];

export const codexHome = () => join(homedir(), '.codex');
/** Inside ~/.codex, since Codex records the path a session was begun under, and cannot open the session without that directory. */
const homeOf = (id: string) => id === firstAccount ? codexHome() : join(codexHome(), `polyforge-${id}`);

export function createCodexAccountDir(id: string): void {
  const own = homeOf(id), shared = codexHome();
  mkdirSync(own, { recursive: true, mode: 0o700 });
  for (const name of sharedDirs) mkdirSync(join(shared, name), { recursive: true, mode: 0o700 });
  for (const name of [...sharedDirs, ...sharedFiles]) symlinkSync(join(shared, name), join(own, name));
}

export const codexAccountEnv = (id: string): Record<string, string> =>
  id === firstAccount ? {} : { CODEX_HOME: homeOf(id), CODEX_SQLITE_HOME: codexHome() };

export function codexAccounts(state: string): SavedAccounts {
  const saved = savedAccounts(state, 'codex');
  // Drop once no host is updated from a version that kept a random mark in `picked`.
  if (saved.picked && !saved.names[saved.picked]) delete saved.picked;
  return saved;
}

/** An open session whose process began under the account's former login starts a new process. */
export function markCodexLogin(state: string, id: string): void {
  const saved = codexAccounts(state);
  saveAccounts(state, 'codex', { ...saved, marks: { ...saved.marks, [id]: randomUUID() } });
}

export function codexAccount(state: string): { key: string; name: string; home: string; env: Record<string, string> } {
  const { names, picked = firstAccount, marks } = codexAccounts(state);
  return { key: `${picked}:${marks?.[picked] ?? ''}`, name: Object.keys(names).length > 1 ? names[picked]! : '新的登录',
    home: homeOf(picked), env: codexAccountEnv(picked) };
}
