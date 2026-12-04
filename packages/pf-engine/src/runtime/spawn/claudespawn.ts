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

import type { Params, Spawner } from '../../spawn/index.ts';
import type { Config } from '../state/index.ts';
import { PiSpawner, type HarnessCmd, type SpawnerOptions, type StepProc } from './spawn.ts';

/**
 * Go: ClaudeStepTools — the step's whole tool surface, pre-approved; nothing else exists. Agent is the
 * fresh-context sub-agent (foreground only); WebFetch/WebSearch stay out (pi parity).
 */
export const ClaudeStepTools = 'Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Agent';

/** Go: claudeIsolationSettings — the flag-level settings of every Claude Code process the station spawns. */
export const claudeIsolationSettings = '{"enabledPlugins":{"cc-plugin-agents-md@builtin":false}}';

/** Go: ClaudeSettingsArgs — ~/.claude/settings.json is the only settings file read; the AGENTS.md loader off. */
export function claudeSettingsArgs(): string[] {
  throw new Error('unimplemented: claudeSettingsArgs');
}

/** Go: ClaudeIsolationArgs — `--safe-mode`, then claudeSettingsArgs (a step, a claude task). */
export function claudeIsolationArgs(): string[] {
  throw new Error('unimplemented: claudeIsolationArgs');
}

/** Go: ClaudeToolArgs — tools as the whole pre-approved surface: no prompt, no MCP server, no slash command. */
export function claudeToolArgs(tools: string): string[] {
  void tools;
  throw new Error('unimplemented: claudeToolArgs');
}

/** Go: ClaudeNoInbox — the switch that keeps Claude Code from opening its cross-session messaging inbox. */
export const ClaudeNoInbox: Readonly<Record<string, string>> = Object.freeze({ CLAUDE_CODE_HARBOR_KITE: '0' });

/**
 * Go: ClaudeIsolationEnv — the switches every Claude Code process the station spawns carries (no inbox, no
 * background tasks, no autoupdater, no nonessential traffic), as name → value in Go's order.
 */
export function claudeIsolationEnv(): Record<string, string> {
  throw new Error('unimplemented: claudeIsolationEnv');
}

/**
 * Go: ClaudeStepEnv — claudeIsolationEnv plus the startup-failure result record and TodoWrite in place of the Tasks
 * family (a claude step's fixed switches).
 */
export function claudeStepEnv(): Record<string, string> {
  throw new Error('unimplemented: claudeStepEnv');
}

/**
 * Go: WithEnv — env with every name adds sets dropped and adds appended (each added name once, with the added
 * value; insertion order: env's survivors, then adds).
 */
export function withEnv(env: Readonly<Record<string, string>>, adds: Readonly<Record<string, string>>): Record<string, string> {
  void env, adds;
  throw new Error('unimplemented: withEnv');
}

/**
 * Go: ReadClaudeSettingsEnv — the env block of <ccDir>/settings.json: null for ccDir "" or an absent file, {} for a
 * file without `env`; a file that exists but is unreadable, is not JSON or whose `env` is not a string map rejects
 * (PfError naming the file, never a value from it).
 */
export function readClaudeSettingsEnv(ccDir: string): Promise<Record<string, string> | null> {
  void ccDir;
  throw new Error('unimplemented: readClaudeSettingsEnv');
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
  void toolWindowMs, declared;
  throw new Error('unimplemented: claudeBashTimeouts');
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
  void settings, toolWindowMs, declared;
  throw new Error('unimplemented: claudeBashTimeoutEnv');
}

/** Go: claudeInitMessageID — the id of a dispatch's initial prompt message: `pf-init-<spawnN>`. */
export function claudeInitMessageID(spawnN: number): string {
  void spawnN;
  throw new Error('unimplemented: claudeInitMessageID');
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
    throw new Error('unimplemented: ClaudeSpawner.bin');
  }

  /**
   * Go: buildCmd — the argv above; env = stepEnv over the station's process.env with every inherited CLAUDECODE,
   * CLAUDE_CODE_*, CLAUDE_CONFIG_DIR, ANTHROPIC_* and BASH_*_TIMEOUT_MS dropped, and the additions PF_WI_ID,
   * PF_DAEMON_ID, claudeStepEnv, PF_DAEMON_SOCKET, the Bash timeouts, PF_TOOL_WINDOW_MS, the step env additions,
   * NODE_COMPILE_CACHE (cfg.dataDir set) and PF_STEP_TOKEN = dispatchSecret. Rejects an invalid session id and an
   * unreadable settings.json.
   */
  buildCmd(p: Params, dispatchSecret: string): Promise<HarnessCmd> {
    void p, dispatchSecret;
    throw new Error('unimplemented: ClaudeSpawner.buildCmd');
  }

  /** Go: Spawn — the token, the detached start with the journal, then the prompt as user message `pf-init-<spawnN>`. */
  spawn(signal: AbortSignal, p: Params): Promise<StepProc> {
    void signal, p;
    throw new Error('unimplemented: ClaudeSpawner.spawn');
  }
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
  spawn(signal: AbortSignal, p: Params): Promise<StepProc> {
    void signal, p;
    throw new Error('unimplemented: HarnessSpawner.spawn');
  }
}

/**
 * Go: DefaultSpawner (runtime.go:499) — the production step spawner (the F22 factory): fills cfg's documented
 * defaults in place (runtime/core fill), then a HarnessSpawner over it. E6 binds one per Cell runtime.
 */
export function defaultSpawner(cfg: Config, opts: SpawnerOptions): HarnessSpawner {
  void cfg, opts;
  throw new Error('unimplemented: defaultSpawner');
}
