import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { firstAccount, gatewayAccount, object } from '@polyforge/contract';
import { claudeLoginOnly } from '@polyforge/contract/host';
import { claudeGateway } from '@polyforge/settings/host';
import { savedAccounts } from './harness/account/saved.ts';
import { claudeConfigDir } from '@polyforge/settings/host';

const sharedDirs = ['projects', 'skills', 'plugins', 'agents', 'commands', 'rules', 'agent-memory', 'output-styles', 'workflows',
  'tasks', 'file-history', 'plans'];
const sharedFiles = ['CLAUDE.md', 'AGENTS.md', 'settings.json'];
export const ownConfiguration = '现有配置';

const configDir = (state: string, id: string) => join(state, 'claude-accounts', id, '.claude');
/** Never name the default account's directory: Claude Code would look for another .claude.json and Keychain entry. */
const configEnv = (state: string, id: string): Record<string, string> =>
  id === firstAccount ? {} : { CLAUDE_CONFIG_DIR: configDir(state, id) };

export function createClaudeAccountDir(state: string, id: string): void {
  const own = configDir(state, id), shared = claudeConfigDir();
  mkdirSync(own, { recursive: true, mode: 0o700 });
  for (const name of sharedDirs) mkdirSync(join(shared, name), { recursive: true, mode: 0o700 });
  for (const name of [...sharedDirs, ...sharedFiles]) symlinkSync(join(shared, name), join(own, name));
}

export const claudeAccountCommand = (state: string, id: string): { env: Record<string, string>; args: string[] } =>
  ({ env: configEnv(state, id), args: ['--settings', JSON.stringify(claudeLoginOnly)] });

export type ClaudeAccount = {
  key: string;
  name: string;
  env: Record<string, string>;
  settings?: Record<string, unknown>;
  mcpArgs: string[];
};

export function claudeAccount(state: string): ClaudeAccount {
  const { names, picked } = savedAccounts(state, 'claude');
  const env = { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' };
  if (!picked) return { key: gatewayAccount, name: claudeGateway()?.name ?? ownConfiguration, env, mcpArgs: [] };
  return { key: picked, name: names[picked]!, env: { ...env, ...configEnv(state, picked) }, settings: claudeLoginOnly,
    mcpArgs: picked === firstAccount ? [] : userMcpArgs() };
}

export type McpState = 'connected' | 'sign-in' | 'disabled' | 'failed';
const mcpStates: Record<string, McpState> = { connected: 'connected', 'needs-auth': 'sign-in', disabled: 'disabled' };
export const mcpState = (status: unknown): McpState => mcpStates[String(status)] ?? 'failed';

export function claudeMcpSignIn({ env }: ClaudeAccount, name: string): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir ? `CLAUDE_CONFIG_DIR='${dir}' claude --mcp-config="$HOME/.claude.json"` : `claude mcp login --no-browser ${name}`;
}

export function claudeMcpSignInWords(account: ClaudeAccount, name: string): string {
  const own = account.env.CLAUDE_CONFIG_DIR;
  if (!own && name.startsWith('claude.ai ')) return '在 Claude 里输入 /mcp 登录';
  return `在终端运行 ${claudeMcpSignIn(account, name)} ${own ? '，进去后输入 /mcp 登录' : ''}`;
}

const userConfigFile = () => join(homedir(), '.claude.json');

export function claudeMcpServers(): Record<string, unknown> | undefined {
  try { return object(object(JSON.parse(readFileSync(userConfigFile(), 'utf8')))?.mcpServers); }
  catch { return; }
}

/** Claude Code refuses to start on a file without `mcpServers` (2.1.355), and most have none. */
const userMcpArgs = (): string[] => claudeMcpServers() ? [`--mcp-config=${userConfigFile()}`] : [];

export function withClaudeSettings(args: readonly string[], settings: ClaudeAccount['settings']): string[] {
  if (!settings) return [...args];
  const at = args.indexOf('--settings');
  if (at === -1) return [...args, '--settings', JSON.stringify(settings)];
  const own = JSON.parse(args[at + 1]!);
  return args.with(at + 1, JSON.stringify({ ...own, ...settings,
    ...(own.env && settings.env ? { env: { ...own.env, ...settings.env } } : {}) }));
}
