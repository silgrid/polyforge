import { fillDefaults } from '../../supervise/index.ts';
/** The step's whole tool surface, pre-approved; nothing else exists. WebFetch/WebSearch stay out, as on Pi. */
export const ClaudeStepTools = 'Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Agent';

/** For every Claude Code process the station spawns: its AGENTS.md loader off. */
export const claudeIsolationSettings = '{"enabledPlugins":{"cc-plugin-agents-md@builtin":false}}';

/** ~/.claude/settings.json is the only settings file read; `settings`: the flag-level JSON. */
export function claudeSettingsArgs(settings: string = claudeIsolationSettings): string[] {
  return ['--setting-sources', 'user', '--settings', settings];
}

export function claudeIsolationArgs(settings: string = claudeIsolationSettings): string[] {
  return ['--safe-mode', ...claudeSettingsArgs(settings)];
}

/** `tools` is the whole surface: no prompt, no MCP server, no slash command. */
export function claudeToolArgs(tools: string): string[] {
  return ['--tools', tools, '--allowedTools', tools,
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--strict-mcp-config', '--disable-slash-commands'];
}

export function withEnv(env: Readonly<Record<string, string>>, adds: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (!Object.hasOwn(adds, name)) out[name] = value;
  return Object.assign(out, adds);
}

export const envBashDefaultTimeout = 'BASH_DEFAULT_TIMEOUT_MS';
export const envBashMaxTimeout = 'BASH_MAX_TIMEOUT_MS';

/** Clamped to the max. */
export const claudeBashDefaultTimeoutMs = 10 * 60_000;
/** The Bash max stays this far under the supervision tool window. */
export const claudeBashToolMarginMs = 60_000;

/** A window ≤ 0 means the supervision default. When the lane declared its own (`declared`), the default is the max. */
export function claudeBashTimeouts(toolWindowMs: number, declared: boolean): [defTimeoutMs: number, maxTimeoutMs: number] {
  const window = fillDefaults({ toolMs: toolWindowMs }).toolMs;
  const maxTimeout = Math.max(window - Math.min(claudeBashToolMarginMs, window / 2), 1);
  if (declared) return [maxTimeout, maxTimeout];
  return [Math.min(claudeBashDefaultTimeoutMs, maxTimeout), maxTimeout];
}

/**
 * Each only when the settings.json env block does not carry it; a default injected beside the operator's own positive max
 * is clamped to it.
 */
export function claudeBashTimeoutEnv(
  settings: Readonly<Record<string, string>> | null,
  toolWindowMs: number,
  declared: boolean,
): Record<string, string> {
  let [defTimeout, maxTimeout] = claudeBashTimeouts(toolWindowMs, declared);
  const s = settings ?? {};
  const out: Record<string, string> = {};
  if (Object.hasOwn(s, envBashMaxTimeout)) {
    const raw = s[envBashMaxTimeout]!.trim();
    if (/^\+?\d+$/.test(raw) && Number(raw) > 0) defTimeout = Math.min(defTimeout, Number(raw));
  } else {
    out[envBashMaxTimeout] = String(Math.trunc(maxTimeout));
  }
  if (!Object.hasOwn(s, envBashDefaultTimeout)) out[envBashDefaultTimeout] = String(Math.trunc(defTimeout));
  return out;
}
