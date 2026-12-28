// No import.meta here: the Playwright specs compile what the station reaches as CommonJS.
export const claudeSignInEnv: readonly string[] = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY',
  'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_HOST_CREDS_FILE', 'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_ANTHROPIC_AWS'];
/** An empty value counts as none and wins over ~/.claude/settings.json and the environment (Claude Code 2.1.355). */
export const claudeLoginOnly = Object.freeze({ apiKeyHelper: '', env: Object.fromEntries(claudeSignInEnv.map(name => [name, ''])) });
export const claudeManagedSettingsEnv: readonly string[] = ['CLAUDE_CODE_MANAGED_SETTINGS_PATH', 'CLAUDE_CODE_REMOTE_SETTINGS_PATH'];

export const ClaudeNoInbox: Readonly<Record<string, string>> = Object.freeze({ CLAUDE_CODE_HARBOR_KITE: '0' });

const claudeHostEnv: Readonly<Record<string, string>> = { ...ClaudeNoInbox, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };

export function claudeIsolationEnv(): Record<string, string> {
  return { ...claudeHostEnv, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' };
}

export function claudeStepEnv(): Record<string, string> {
  return { ...claudeHostEnv, CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1', CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1', CLAUDE_CODE_ENABLE_TASKS: 'false' };
}
