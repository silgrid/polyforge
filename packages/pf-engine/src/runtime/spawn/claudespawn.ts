// claudespawn.ts — Go: internal/polyforge/runtime/claudespawn.go (polyforge#286 dev.29 D1c, TS-SPLIT F22): the
// step spawner of the Claude Code harness (polyforge#159) and its isolation profile, shared with the task runner
// (E8): one headless `claude -p` process per dispatch in interactive mode (stream-json in and out), alive across
// turns, on the operator's ~/.claude (claudeConfigDir), never handed a credential.
//
//   <claude_bin> -p --safe-mode --setting-sources user
//     --settings {"enabledPlugins":{"cc-plugin-agents-md@builtin":false}}
//     --output-format stream-json --verbose --include-partial-messages
//     --input-format stream-json
//     --session-id <uuid> | --resume <uuid>
//     [--model <claude id>] [--effort <level>]
//     --tools <ClaudeStepTools> --allowedTools <ClaudeStepTools>
//     --permission-mode dontAsk --permission-prompts none
//     --strict-mcp-config --disable-slash-commands
//
// The header of the Go file records what each flag and switch closes (measured on Claude Code 2.1.319–2.1.322).
//
// Not ported: ClaudeTokenMode (TS-SPLIT §9.1 E-5, summarize only), ClaudeBackgroundTools (E-8, a test-only list —
// the TS test carries its own), claudeUserMessage and claudeLifecycleCompleted (HX2 frame/claude.ts).

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ClaudeStreamInputArgs, ClaudeStreamOutputArgs, attachClaude } from '@polyforge/harness/frame';
import { gotext } from '@polyforge/pf-core/config';
import { PfError, WrappedError } from '@polyforge/pf-core/errors';
import * as harness from '@polyforge/pf-core/harness';
import type { Params, Spawner } from '../../spawn/index.ts';
import { fillDefaults } from '../../supervise/index.ts';
import { EnvStepToken } from '../../token/index.ts';
import { fill, liveClaudeBin } from '../core/index.ts';
import { stepEnv, stepEnvAdditions, stepToolWindowMs } from '../proc/index.ts';
import type { Config } from '../state/index.ts';
import {
  PiSpawner, deriveStep, frameOptions, stepEnvParams, type HarnessCmd, type SpawnerOptions, type StepProc,
} from './spawn.ts';
import { EnvNodeCompileCache, claudeConfigDir, nodeCompileCacheDir } from './stepagentdir.ts';
import { toolWindowEnv } from './toolwindow.ts';

/**
 * Go: ClaudeStepTools — the step's whole tool surface, pre-approved; nothing else exists. Agent is the
 * fresh-context sub-agent (foreground only); WebFetch/WebSearch stay out (pi parity).
 */
export const ClaudeStepTools = 'Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Agent';

/** Go: claudeIsolationSettings — the flag-level settings of every Claude Code process the station spawns. */
export const claudeIsolationSettings = '{"enabledPlugins":{"cc-plugin-agents-md@builtin":false}}';

/** Go: ClaudeSettingsArgs — ~/.claude/settings.json is the only settings file read; the AGENTS.md loader off. */
export function claudeSettingsArgs(): string[] {
  return ['--setting-sources', 'user', '--settings', claudeIsolationSettings];
}

/** Go: ClaudeIsolationArgs — `--safe-mode`, then claudeSettingsArgs (a step, a claude task). */
export function claudeIsolationArgs(): string[] {
  return ['--safe-mode', ...claudeSettingsArgs()];
}

/** Go: ClaudeToolArgs — tools as the whole pre-approved surface: no prompt, no MCP server, no slash command. */
export function claudeToolArgs(tools: string): string[] {
  return ['--tools', tools, '--allowedTools', tools,
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--strict-mcp-config', '--disable-slash-commands'];
}

/** Go: ClaudeNoInbox — the switch that keeps Claude Code from opening its cross-session messaging inbox. */
export const ClaudeNoInbox: Readonly<Record<string, string>> = Object.freeze({ CLAUDE_CODE_HARBOR_KITE: '0' });

/**
 * Go: ClaudeIsolationEnv — the switches every Claude Code process the station spawns carries (no inbox, no
 * background tasks, no autoupdater, no nonessential traffic), as name → value in Go's order.
 */
export function claudeIsolationEnv(): Record<string, string> {
  return {
    ...ClaudeNoInbox,
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

/**
 * Go: ClaudeStepEnv — claudeIsolationEnv plus the startup-failure result record and TodoWrite in place of the Tasks
 * family (a claude step's fixed switches).
 */
export function claudeStepEnv(): Record<string, string> {
  return { ...claudeIsolationEnv(), CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1', CLAUDE_CODE_ENABLE_TASKS: 'false' };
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
    throw new PfError('', `the claude settings.json is unreadable (${goPathErrorText('open', path, err)})`);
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

/** Go's *PathError text ("<op> <path>: <strerror>") for the errno codes a settings read can meet. */
function goPathErrorText(op: string, path: string, err: unknown): string {
  const code = (err as NodeJS.ErrnoException).code ?? '';
  const text = ({ EACCES: 'permission denied', EISDIR: 'is a directory', ENOTDIR: 'not a directory', ELOOP: 'too many levels of symbolic links', EIO: 'input/output error' } as Record<string, string>)[code];
  return `${op} ${path}: ${text ?? (err instanceof Error ? err.message : String(err))}`;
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
    const n = parseInt64(gotext.trimSpace(s[envBashMaxTimeout]!));
    if (n !== null && n > 0n) defTimeout = Math.min(defTimeout, Number(n));
  } else {
    out[envBashMaxTimeout] = String(Math.trunc(maxTimeout));
  }
  if (!Object.hasOwn(s, envBashDefaultTimeout)) out[envBashDefaultTimeout] = String(Math.trunc(defTimeout));
  return out;
}

/** Go's strconv.ParseInt(v, 10, 64): an optional sign and decimal digits within int64; null when it errs. */
function parseInt64(v: string): bigint | null {
  if (!/^[+-]?[0-9]+$/.test(v)) return null;
  const n = BigInt(v);
  return n > 0x7fffffffffffffffn || n < -0x8000000000000000n ? null : n;
}

/** Go: claudeInitMessageID — the id of a dispatch's initial prompt message: `pf-init-<spawnN>`. */
export function claudeInitMessageID(spawnN: number): string {
  return 'pf-init-' + String(spawnN);
}

/** Go: claudeSpawner — derives Claude Code step processes; reads the shared Config at spawn time. */
export class ClaudeSpawner implements Spawner {
  readonly cfg: Config;
  readonly opts: SpawnerOptions;

  constructor(cfg: Config, opts: SpawnerOptions) {
    this.cfg = cfg;
    this.opts = opts;
  }

  /** Go: bin — the live claude binary (runtime/core liveClaudeBin), else "claude" (the --claude-bin injection point). */
  bin(): string {
    return liveClaudeBin(this.cfg) || 'claude';
  }

  /**
   * Go: buildCmd — the argv above; env = stepEnv over the station's process.env with every inherited CLAUDECODE,
   * CLAUDE_CODE_*, CLAUDE_CONFIG_DIR, ANTHROPIC_* and BASH_*_TIMEOUT_MS dropped, and the additions PF_WI_ID,
   * PF_DAEMON_ID, claudeStepEnv, PF_DAEMON_SOCKET, the Bash timeouts, PF_TOOL_WINDOW_MS, the step env additions,
   * NODE_COMPILE_CACHE (cfg.dataDir set) and PF_STEP_TOKEN = dispatchSecret. Rejects an invalid session id and an
   * unreadable settings.json.
   */
  async buildCmd(p: Params, dispatchSecret: string): Promise<HarnessCmd> {
    const cfg = this.cfg;
    const session = p.harnessSession ?? '';
    if (!harness.validSessionID(session)) {
      throw new PfError('', `runtime: claude spawn without a valid session id (${gotext.goQuote(session)})`);
    }
    let settings: Record<string, string> | null;
    try {
      settings = await readClaudeSettingsEnv(claudeConfigDir());
    } catch (err) {
      throw new WrappedError('runtime: claude spawn refused: ', err);
    }
    const bin = this.bin();
    const args = ['-p', ...claudeIsolationArgs(), ...ClaudeStreamOutputArgs, ...ClaudeStreamInputArgs];
    if (p.resume) args.push('--resume', session);
    else args.push('--session-id', session);
    if (p.model) args.push('--model', p.model);
    // polyforge#176: the candidate's effort rides --effort
    if (p.effort) args.push(...(harness.effortArgs({ harness: harness.Claude, model: '', effort: p.effort }) ?? []));
    args.push(...claudeToolArgs(ClaudeStepTools));
    const additions: Record<string, string> = { PF_WI_ID: p.workItemID ?? '', PF_DAEMON_ID: cfg.machineID ?? '', ...claudeStepEnv() };
    if (cfg.daemonSocket) additions.PF_DAEMON_SOCKET = cfg.daemonSocket;
    // the Bash tool's timeouts follow the supervision tool window — the step's own when its lane declares one, then
    // default = max — unless the settings.json env block carries the key
    const window = stepToolWindowMs(cfg, stepEnvParams(p));
    Object.assign(additions, claudeBashTimeoutEnv(settings, window, (p.toolWindowMs ?? 0) > 0));
    // the harness-neutral tool window binding every step carries
    Object.assign(additions, toolWindowEnv(window));
    Object.assign(additions, await stepEnvAdditions(cfg, stepEnvParams(p), bin));
    if (cfg.dataDir) additions[EnvNodeCompileCache] = nodeCompileCacheDir(cfg.dataDir);
    additions[EnvStepToken] = dispatchSecret;
    // Zero credential injection (polyforge#171): the operator's ~/.claude (its settings.json env block or its OAuth
    // login) is the credential. No inherited Claude Code marker or switch, CLAUDE_CONFIG_DIR (the step runs on
    // $HOME/.claude, polyforge#292), ANTHROPIC_* or Bash timeout reaches the step — only the adapter's own; the
    // station's allow-list (stepEnv) already keeps them out, this is Go's claude rule kept at its one home.
    const base: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(process.env)) if (!claudeInheritedDropped(name)) base[name] = value;
    return {
      bin,
      args,
      cwd: p.capsuleDir ?? '',
      env: stepEnv({ base, additions, secrets: cfg.envSecrets ?? [] }),
    };
  }

  /** Go: Spawn — the token, the detached start with the journal, then the prompt as user message `pf-init-<spawnN>`. */
  async spawn(signal: AbortSignal, p: Params): Promise<StepProc> {
    void signal;
    const prompt = p.initialPrompt ?? '';
    if (prompt === '') throw new PfError('', 'runtime: spawn without an initial prompt');
    return deriveStep(this.opts, p, (dispatchSecret) => this.buildCmd(p, dispatchSecret),
      (child) => attachClaude(child, (_record, line) => p.onRecord?.(line), frameOptions(p)),
      (frames) => frames.send(claudeInitMessageID(p.spawnN ?? 0), prompt));
  }
}

/** The inherited names a claude step never gets (Go claudeSpawner.buildCmd's filter). */
function claudeInheritedDropped(name: string): boolean {
  return name === envBashDefaultTimeout || name === envBashMaxTimeout || name === 'CLAUDECODE' ||
    name.startsWith('CLAUDE_CODE_') || name === 'CLAUDE_CONFIG_DIR' || name.startsWith('ANTHROPIC_');
}

/** Go: harnessSpawner — dispatches each derivation to its step harness's spawner (pi or claude). */
export class HarnessSpawner implements Spawner {
  readonly pi: PiSpawner;
  readonly claude: ClaudeSpawner;

  constructor(cfg: Config, opts: SpawnerOptions) {
    this.pi = new PiSpawner(cfg, opts);
    this.claude = new ClaudeSpawner(cfg, opts);
  }

  /** Go: Spawn — rejects an unknown harness ("runtime: unknown step harness %q"). */
  async spawn(signal: AbortSignal, p: Params): Promise<StepProc> {
    switch (harness.of(p.harness)) {
      case harness.Pi:
        return this.pi.spawn(signal, p);
      case harness.Claude:
        return this.claude.spawn(signal, p);
    }
    throw new PfError('', `runtime: unknown step harness ${gotext.goQuote(p.harness ?? '')}`);
  }
}

/**
 * Go: DefaultSpawner (runtime.go:499) — the production step spawner (the F22 factory): fills cfg's documented
 * defaults in place (runtime/core fill), then a HarnessSpawner over it. E6 binds one per Cell runtime.
 */
export function defaultSpawner(cfg: Config, opts: SpawnerOptions): HarnessSpawner {
  fill(cfg);
  return new HarnessSpawner(cfg, opts);
}
