// What a Claude Code of this host runs on: the account picked in 设置 › Harness, or its own settings as they are (the gateway,
// a sign-in written by hand). Each further account signs in in a config directory of its own; everything else in there is a
// link to the default one, so a session goes on under any of them.
import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { firstAccount, gatewayAccount, object } from '@polyforge/contract';
import { claudeLoginOnly } from '@polyforge/contract/host';
import { claudeGateway } from '@polyforge/settings/service';
import { savedAccounts } from './harness/account/saved.ts';
import { claudeConfigDir } from './runtime/spawn/stepagentdir.ts';

const sharedDirs = ['projects', 'skills', 'plugins', 'agents', 'commands', 'rules', 'agent-memory', 'output-styles', 'workflows',
  'tasks', 'file-history', 'plans'];
const sharedFiles = ['CLAUDE.md', 'AGENTS.md', 'settings.json'];
/** What a sign-in set outside the page is called where the gateway would stand. */
export const ownConfiguration = '现有配置';

const configDir = (state: string, id: string) => join(state, 'claude-accounts', id, '.claude');
/** The default account's directory is never named: Claude Code would then look for another .claude.json and Keychain entry. */
const configEnv = (state: string, id: string): Record<string, string> =>
  id === firstAccount ? {} : { CLAUDE_CONFIG_DIR: configDir(state, id) };

/** Makes the directory of a new account. Its .claude.json is its own: it says whose the login is. */
export function createClaudeAccountDir(state: string, id: string): void {
  const own = configDir(state, id), shared = claudeConfigDir();
  mkdirSync(own, { recursive: true, mode: 0o700 });
  for (const name of sharedDirs) mkdirSync(join(shared, name), { recursive: true, mode: 0o700 });
  // A link to a file not there yet: what is written through it later is the default directory's.
  for (const name of [...sharedDirs, ...sharedFiles]) symlinkSync(join(shared, name), join(own, name));
}

/** One account's own commands (status, sign-in, sign-out, quota): their environment, and what goes before the subcommand. */
export const claudeAccountCommand = (state: string, id: string): { env: Record<string, string>; args: string[] } =>
  ({ env: configEnv(state, id), args: ['--settings', JSON.stringify(claudeLoginOnly)] });

export type ClaudeAccount = {
  /** A process started under another key has to be replaced to run on this one. */
  key: string;
  name: string;
  /** Added last to the environment of every Claude Code the host starts for a session, a step or a task. */
  env: Record<string, string>;
  /** For withClaudeSettings; none leaves the launch as it is. */
  settings?: Record<string, unknown>;
  /** The user's own MCP servers, which another config directory does not know: for a session, never for a step or a task. */
  mcpArgs: string[];
};

/** Read at every launch: the account in use now. `state`: the host's state directory. */
export function claudeAccount(state: string): ClaudeAccount {
  const { names, picked } = savedAccounts(state, 'claude');
  const env = { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' };
  if (!picked) return { key: gatewayAccount, name: claudeGateway()?.name ?? ownConfiguration, env, mcpArgs: [] };
  return { key: picked, name: names[picked]!, env: { ...env, ...configEnv(state, picked) }, settings: claudeLoginOnly,
    mcpArgs: picked === firstAccount ? [] : userMcpArgs() };
}

function userMcpArgs(): string[] {
  const file = join(homedir(), '.claude.json');
  // Claude Code refuses to start on a file without `mcpServers` (2.1.355), and most have none.
  try { return object(object(JSON.parse(readFileSync(file, 'utf8')))?.mcpServers) ? [`--mcp-config=${file}`] : []; }
  catch { return []; }
}

/** `args` with `settings` joined into their one `--settings`, or given one: Claude Code reads the last alone. */
export function withClaudeSettings(args: readonly string[], settings: ClaudeAccount['settings']): string[] {
  if (!settings) return [...args];
  const at = args.indexOf('--settings');
  if (at === -1) return [...args, '--settings', JSON.stringify(settings)];
  const own = JSON.parse(args[at + 1]!);
  return args.with(at + 1, JSON.stringify({ ...own, ...settings,
    ...(own.env && settings.env ? { env: { ...own.env, ...settings.env } } : {}) }));
}
