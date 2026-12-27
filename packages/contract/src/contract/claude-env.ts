// The Claude Code variables that sign in or pick a provider, and those that point it at other settings. 设置 › Harness ›
// 环境变量 never sets, reveals or deletes them (harness-env.ts), and a gateway is not saved beside one (model-connections.ts).
// A module of its own, without import.meta: station.ts reaches it through harness-env.ts, and the Playwright specs compile
// what the station reaches as CommonJS.
export const claudeSignInEnv: readonly string[] = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY',
  'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_HOST_CREDS_FILE', 'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_ANTHROPIC_AWS'];
/**
 * The `--settings` under which Claude Code uses its subscription login and nothing else: an empty value counts as none, and
 * wins over the gateway in ~/.claude/settings.json and over the environment (2.1.355).
 */
export const claudeLoginOnly = Object.freeze({ apiKeyHelper: '', env: Object.fromEntries(claudeSignInEnv.map(name => [name, ''])) });
export const claudeManagedSettingsEnv: readonly string[] = ['CLAUDE_CODE_MANAGED_SETTINGS_PATH', 'CLAUDE_CODE_REMOTE_SETTINGS_PATH'];

// Settings must know the reserved names without loading the step runtime.
export const ClaudeNoInbox: Readonly<Record<string, string>> = Object.freeze({ CLAUDE_CODE_HARBOR_KITE: '0' });

const claudeHostEnv: Readonly<Record<string, string>> = { ...ClaudeNoInbox, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };

/** A one-shot task's: nothing waits for work it would leave in the background. */
export function claudeIsolationEnv(): Record<string, string> {
  return { ...claudeHostEnv, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' };
}

/** A step's: its session waits for its background work, but would not see what a sub-agent's own sub-agent leaves running. */
export function claudeStepEnv(): Record<string, string> {
  return { ...claudeHostEnv, CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1', CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1', CLAUDE_CODE_ENABLE_TASKS: 'false' };
}
