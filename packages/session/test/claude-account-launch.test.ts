// carries: packages/session/src/claude-account.ts packages/contract/src/contract/claude-env.ts
// What the account in use adds to a Claude Code the host starts: a session, a step or a task.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeLoginOnly, claudeSignInEnv } from '@polyforge/contract/host';
import { claudeSubagentArgs, NATIVE_CLAUDE_SUBAGENTS } from '../src/adapters/claude-subagents.ts';
import { withPermissionRules } from '../src/adapters/claude.ts';
import { claudeAccount, claudeAccountCommand, withClaudeSettings } from '../src/claude-account.ts';
import { claudeDispatch } from '../src/driver.ts';
import { saveAccounts } from '../src/harness/account/saved.ts';
import { claudeHome, gatewaySettings } from './fixtures/claude-home.ts';

const dialog = { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' };
const names = { default: '默认账号', b: '第二个' };
const settingsOf = (args: string[]) => {
  assert.equal(args.filter(arg => arg === '--settings').length, 1);
  return JSON.parse(args[args.indexOf('--settings') + 1]!);
};
/** A session's inline arguments, with subagents on and off, and a step's. */
const launches = () => {
  const rules = { deny: ['Bash(rm:*)'] };
  const off = { ...NATIVE_CLAUDE_SUBAGENTS, enabled: false };
  return [claudeSubagentArgs(NATIVE_CLAUDE_SUBAGENTS), claudeSubagentArgs(off), withPermissionRules(claudeSubagentArgs(NATIVE_CLAUDE_SUBAGENTS), rules),
    withPermissionRules(claudeSubagentArgs(off), rules), claudeDispatch({ kind: 'step', env: {} }, '/work')];
};

test('nothing picked, a gateway or none: the launch is what it was but for the one variable', t => {
  const { state, settings } = claudeHome(t);
  assert.deepEqual(claudeAccount(state), { key: 'gateway', name: '现有配置', env: dialog, mcpArgs: [] });
  settings(gatewaySettings());
  assert.deepEqual(claudeAccount(state), { key: 'gateway', name: '公司网关', env: dialog, mcpArgs: [] });
  for (const args of launches()) assert.deepEqual(withClaudeSettings(args, claudeAccount(state).settings), args);
  assert.deepEqual(launches()[2], ['--settings', '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1"},"permissions":{"deny":["Bash(rm:*)"]}}']);
  assert.deepEqual(launches()[3], ['--disallowedTools=Agent,Workflow', '--settings', '{"permissions":{"deny":["Bash(rm:*)"]}}']);
});

test('the default account is run without a directory, a further one in its own, both on their login alone', t => {
  const { state, settings } = claudeHome(t);
  settings(gatewaySettings());
  saveAccounts(state, 'claude', { names, picked: 'default' });
  assert.deepEqual(claudeAccount(state), { key: 'default', name: '默认账号', env: dialog, settings: claudeLoginOnly, mcpArgs: [] });
  saveAccounts(state, 'claude', { names, picked: 'b' });
  assert.deepEqual(claudeAccount(state), { key: 'b', name: '第二个', settings: claudeLoginOnly, mcpArgs: [],
    env: { ...dialog, CLAUDE_CONFIG_DIR: join(state, 'claude-accounts', 'b', '.claude') } });
});

test('a login alone blanks every sign-in there is, in the one --settings beside what was there', () => {
  for (const name of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_ANTHROPIC_AWS']) {
    assert.ok(claudeSignInEnv.includes(name), name);
  }
  const blank = Object.fromEntries(claudeSignInEnv.map(name => [name, '']));
  const merged = launches().map(args => settingsOf(withClaudeSettings(args, claudeLoginOnly)));
  const env = { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1', ...blank };
  const permissions = { deny: ['Bash(rm:*)'] };
  assert.deepEqual(merged, [{ apiKeyHelper: '', env }, { apiKeyHelper: '', env: blank }, { apiKeyHelper: '', env, permissions },
    { apiKeyHelper: '', env: blank, permissions }, { apiKeyHelper: '', env: blank, enabledPlugins: { 'cc-plugin-agents-md@builtin': false } }]);
});

test('a further account gets the user\'s own MCP servers, and nothing from a file without any', t => {
  const { state, home } = claudeHome(t);
  const file = join(home, '.claude.json');
  saveAccounts(state, 'claude', { names, picked: 'b' });
  writeFileSync(file, '{"hasCompletedOnboarding":true}');
  assert.deepEqual(claudeAccount(state).mcpArgs, []);
  writeFileSync(file, '{"mcpServers":{"mine":{"command":"mine"}}}');
  assert.deepEqual(claudeAccount(state).mcpArgs, [`--mcp-config=${file}`]);
  saveAccounts(state, 'claude', { names, picked: 'default' });
  assert.deepEqual(claudeAccount(state).mcpArgs, []);
});

test('an account\'s own commands run on its login, without the variable of a session', t => {
  const { state } = claudeHome(t);
  const args = ['--settings', JSON.stringify(claudeLoginOnly)];
  assert.deepEqual(claudeAccountCommand(state, 'default'), { env: {}, args });
  assert.deepEqual(claudeAccountCommand(state, 'b'), { env: { CLAUDE_CONFIG_DIR: join(state, 'claude-accounts', 'b', '.claude') }, args });
});
