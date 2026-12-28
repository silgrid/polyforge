import { fillDefaults } from '../../supervise/index.ts';
export const ClaudeStepTools = 'Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Agent';

export const claudeIsolationSettings = '{"enabledPlugins":{"cc-plugin-agents-md@builtin":false}}';

export function claudeSettingsArgs(settings: string = claudeIsolationSettings): string[] {
  return ['--setting-sources', 'user', '--settings', settings];
}

export function claudeIsolationArgs(settings: string = claudeIsolationSettings): string[] {
  return ['--safe-mode', ...claudeSettingsArgs(settings)];
}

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

export const claudeBashDefaultTimeoutMs = 10 * 60_000;
export const claudeBashToolMarginMs = 60_000;

export function claudeBashTimeouts(toolWindowMs: number, declared: boolean): [defTimeoutMs: number, maxTimeoutMs: number] {
  const window = fillDefaults({ toolMs: toolWindowMs }).toolMs;
  const maxTimeout = Math.max(window - Math.min(claudeBashToolMarginMs, window / 2), 1);
  if (declared) return [maxTimeout, maxTimeout];
  return [Math.min(claudeBashDefaultTimeoutMs, maxTimeout), maxTimeout];
}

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
