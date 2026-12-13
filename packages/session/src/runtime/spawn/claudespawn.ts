import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PfError } from '@polyforge/kernel';
import { fillDefaults } from '../../supervise/index.ts';
/**
 * Go: ClaudeStepTools — the step's whole tool surface, pre-approved; nothing else exists. Agent is the
 * fresh-context sub-agent (foreground only); WebFetch/WebSearch stay out (pi parity).
 */
export const ClaudeStepTools = 'Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Agent';

/** Go: claudeIsolationSettings — the flag-level settings of every Claude Code process the station spawns. */
export const claudeIsolationSettings = '{"enabledPlugins":{"cc-plugin-agents-md@builtin":false}}';

/**
 * Go: ClaudeSettingsArgs — ~/.claude/settings.json is the only settings file read; the AGENTS.md loader off.
 * settings: the flag-level JSON (a step's access merged into claudeIsolationSettings; the default for the others).
 */
export function claudeSettingsArgs(settings: string = claudeIsolationSettings): string[] {
  return ['--setting-sources', 'user', '--settings', settings];
}

/** Go: ClaudeIsolationArgs — `--safe-mode`, then claudeSettingsArgs (a step, a claude task). */
export function claudeIsolationArgs(settings: string = claudeIsolationSettings): string[] {
  return ['--safe-mode', ...claudeSettingsArgs(settings)];
}

/** Go: ClaudeToolArgs — tools as the whole pre-approved surface: no prompt, no MCP server, no slash command. */
export function claudeToolArgs(tools: string): string[] {
  return ['--tools', tools, '--allowedTools', tools,
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--strict-mcp-config', '--disable-slash-commands'];
}

/**
 * Go: WithEnv — env with every name adds sets dropped and adds appended (each added name once, with the added
 * value; insertion order: env's survivors, then adds).
 */
export function withEnv(env: Readonly<Record<string, string>>, adds: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (!Object.hasOwn(adds, name)) out[name] = value;
  return Object.assign(out, adds);
}

/**
 * Go: ReadClaudeSettingsEnv — the env block of <ccDir>/settings.json: null for ccDir "" or an absent file, {} for a
 * file without `env`; a file that exists but is unreadable, is not JSON or whose `env` is not a string map rejects
 * (PfError naming the file, never a value from it).
 */
export async function readClaudeSettingsEnv(ccDir: string): Promise<Record<string, string> | null> {
  if (ccDir === '') return null;
  const path = join(ccDir, 'settings.json');
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new PfError('', `the claude settings.json is unreadable (${path}: ${(err as NodeJS.ErrnoException).code})`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    throw new PfError('', `the claude settings.json ${path} does not parse as JSON (offset ${syntaxOffset(err, raw)})`);
  }
  const env = settingsEnvField(doc);
  if (env === undefined) throw new PfError('', `the claude settings.json ${path} does not parse into an \`env\` string map`);
  return env;
}

/**
 * The `env` field as Go's json.Unmarshal into struct{ Env map[string]string } reads it: a top-level null or an
 * object without the key → {} (Go: no `env` key is an empty block); a key matching "env" case-insensitively (the
 * last one wins); a null block → {}; a null value → "" (Go leaves the zero string); anything else → undefined (the
 * refusal).
 */
function settingsEnvField(doc: unknown): Record<string, string> | undefined {
  if (doc === null) return {};
  if (typeof doc !== 'object' || Array.isArray(doc)) return undefined;
  let block: unknown = null;
  for (const [key, value] of Object.entries(doc)) if (key.toLowerCase() === 'env') block = value;
  if (block === null) return {};
  if (typeof block !== 'object' || Array.isArray(block)) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(block)) {
    if (value === null) out[name] = '';
    else if (typeof value === 'string') out[name] = value;
    else return undefined;
  }
  return out;
}

/** Go's json.SyntaxError.Offset, approximated from V8's message (the bytes read before the error). */
function syntaxOffset(err: unknown, raw: string): number {
  const m = /position (\d+)/.exec(err instanceof Error ? err.message : '');
  return m ? Number(m[1]) + 1 : Buffer.byteLength(raw);
}

/** Go: envBashDefaultTimeout / envBashMaxTimeout — Claude Code's Bash tool timeout variables. */
export const envBashDefaultTimeout = 'BASH_DEFAULT_TIMEOUT_MS';
export const envBashMaxTimeout = 'BASH_MAX_TIMEOUT_MS';

/** Go: claudeBashDefaultTimeout (10m) — a claude step's Bash default timeout (clamped to the max). */
export const claudeBashDefaultTimeoutMs = 10 * 60_000;
/** Go: claudeBashToolMargin (1m) — the Bash max stays this far under the supervision tool window. */
export const claudeBashToolMarginMs = 60_000;

/**
 * Go: claudeBashTimeouts — [default, max] for the tool window (≤ 0 = the supervision default through
 * fillDefaults): max = window − min(1m, window/2), at least 1 ms; default = min(10m, max), or max when the lane
 * declared its own window.
 */
export function claudeBashTimeouts(toolWindowMs: number, declared: boolean): [defTimeoutMs: number, maxTimeoutMs: number] {
  const window = fillDefaults({ toolMs: toolWindowMs }).toolMs;
  const maxTimeout = Math.max(window - Math.min(claudeBashToolMarginMs, window / 2), 1);
  if (declared) return [maxTimeout, maxTimeout];
  return [Math.min(claudeBashDefaultTimeoutMs, maxTimeout), maxTimeout];
}

/**
 * Go: claudeBashTimeoutEnv — the Bash timeout variables the adapter adds, each only when the settings.json env block
 * does not carry it; a default injected beside the operator's own positive max is clamped to it.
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
