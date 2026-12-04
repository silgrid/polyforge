// dispatch.ts — Go: internal/polyforge/task/dispatch.go (polyforge#286 dev.29 E8, TS-SPLIT F21).
//
// The streamed one-shot harness runner of the task lane. One run is ONE fresh harness process in the project's
// workspace: no session, no resume; the prompt is the whole stdin, the stdout records feed the usage parser (the
// token cap), the supervision translator + tracker (the stuck rules 0/2/3, polyforge#72 AC9) and the context
// tracker (polyforge#230), and the process group is killed the moment the budget is crossed, a stuck verdict fires
// or the caller's signal (wall budget / cancel / shutdown) ends.
//
// Ownership (HX2 interface §3): the frames are @polyforge/harness/frame's attachOnce, the detached derivation is D1c's
// startHarness (setsid, three pipes), the claude isolation profile is D1c's; the argv, the environment, the billing,
// the stuck judgement and the report are this file's. The environment goes through D1b's stepEnv only (the
// allow-list, never a PF_* glob) and carries the task token PF_TASK_TOKEN (K0 F4; claims.step = the task id,
// claims.wi = the work item it serves or "", kind 'task'), minted per attempt and revoked when the process is gone.
//
// Not ported: the read-only tool profile (ReadOnlyClaudeTools/ReadOnlyPiTools, RunSpec.ReadOnlyTools — §9.1 E-4).

import type { ChildProcess } from 'node:child_process';
import type { protocol } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import type { Candidate } from '@polyforge/pf-core/harness';
import type { Stdio } from '@polyforge/harness/frame';
import type { Derivation, HarnessCmd } from '../runtime/spawn/index.ts';
import type { TokenIssuer } from '../seams/token.ts';
import type { Cause, Defaults } from '../supervise/index.ts';

/** Go RunSpec: one runner call — one candidate, one prompt, the task's remaining token budget, the harness's directory. */
export interface RunSpec {
  candidate: Candidate;
  /** the harness's whole stdin (the manager's dispatched prompt) */
  prompt: string;
  /** the task's REMAINING token budget for this attempt */
  maxTokens: number;
  workDir: string;
  taskID: string;
  /** the work item the task serves (Spec.analysis_of), "" for none: the token's claims.wi */
  workItem: string;
  /** the attempt's ordinal within the task (1 = the first candidate): the token's claims.spawnN */
  attempt: number;
  /** the task's scratch directories (PF_SCRATCH_DIR / PF_SCRATCH_RAW_DIR); "" = none wired */
  scratchTaskDir: string;
  scratchRawDir: string;
  /** the stuck-detection bounds of this attempt (zero silence = the harness granularity's default) */
  limits: Defaults;
  /** called with the attempt's context usage whenever a stream record changes it (a fresh value each call) */
  onContext?: ((u: protocol.ContextUsage | null) => void) | null;
}

/**
 * Go StuckError: the runner's stuck verdict — rule 0 harness_silent, 2 model_hung or 3 tool_hung fired, the
 * candidate's process group was killed, and the manager switches to the next candidate inside the remaining budget.
 * (`stuckCause`, not Go's `Cause`: Error#cause is the standard cause chain asPfError walks.)
 */
export class StuckError extends PfError {
  readonly stuckCause: Cause;
  readonly evidence: string;

  constructor(cause: Cause, evidence: string) {
    super('', `judged stuck (${cause}): ${evidence}`);
    this.name = 'StuckError';
    this.stuckCause = cause;
    this.evidence = evidence;
  }
}

/** Go RunResult: what one run observed; tokenCapped when the runner itself killed the process for crossing maxTokens. */
export interface RunResult {
  report: string;
  tokens: number;
  tokenCapped: boolean;
}

/** Go's (RunResult, error) pair: a stuck verdict and a failure still carry the run's report and tokens. */
export interface RunOutcome {
  result: RunResult;
  err: Error | null;
}

/** Go Runner: the dispatch seam (ExecRunner in the station, a fake in tests). progress gets the running token total. */
export interface Runner {
  run(signal: AbortSignal, spec: RunSpec, progress?: ((tokens: number) => void) | null): Promise<RunOutcome>;
}

/** The task agent's whole claude tool surface (the lane's scope, not a security boundary). */
export const TaskClaudeTools = 'Read,Glob,Grep,Bash,WebSearch,WebFetch';
/** The pi equivalent (pi's built-in read/search tools plus bash). */
export const TaskPiTools = 'read,grep,find,ls,bash';

/**
 * Go resolveBin: the configured name looked up on PATH (a bare `claude` is the station's), then its symlink target
 * (a native installer links a stable name to a versioned binary); unresolvable → the configured value unchanged.
 */
export function resolveBin(bin: string, path?: string): Promise<string> {
  void bin, path;
  throw new Error('unimplemented: resolveBin');
}

/** The detached derivation primitive the runner starts a harness with (D1c startHarness's shape; no journal, no TMPDIR). */
export type StartHarness = <F extends Stdio>(
  cmd: HarnessCmd,
  p: Record<string, never>,
  attach: (child: ChildProcess) => F,
) => Promise<Derivation<F>>;

/** Go ExecRunner's fields: what the station wires (E6) — the binaries, the step agent dir, its identity and the token issuer. */
export interface ExecRunnerOptions {
  /** --pi-bin; "" = `pi` on the station's PATH */
  piBin: string;
  /** the live --claude-bin; null or "" = `claude` on the station's PATH */
  claudeBin?: (() => string) | null;
  /** the claude config dir whose settings.json a claude run pre-checks (D1c claudeConfigDir()) */
  claudeConfigDir: string;
  /** pi's station-owned step agent dir (D1c stepAgentDir(cfg)): PI_CODING_AGENT_DIR */
  piAgentDir: string;
  /** PF_DAEMON_ID */
  daemonID: string;
  /** PF_DAEMON_SOCKET ("" = none) */
  socketPath: string;
  /** the Cell the task runs on: the token's claims.cell */
  cell: string;
  /** mints the per-attempt task token (PF_TASK_TOKEN) and revokes it when the process is gone */
  tokens: TokenIssuer;
  /** configured secret values stepEnv drops from the inherited environment (runtime Config.envSecrets) */
  envSecrets?: (() => readonly string[]) | null;
  /** NODE_COMPILE_CACHE for the task agent (G7 a; D1c nodeCompileCacheDir(dataDir)); "" = not set */
  nodeCompileCacheDir?: string;
  /** the station's environment stepEnv filters (default process.env) */
  baseEnv?: (() => Readonly<Record<string, string | undefined>>) | null;
  /** the derivation primitive (default D1c startHarness) */
  start?: StartHarness | null;
}

/** Go ExecRunner: runs the real harness binaries. */
export class ExecRunner implements Runner {
  readonly options: ExecRunnerOptions;

  constructor(options: ExecRunnerOptions) {
    this.options = options;
  }

  /** Go bin: the resolved executable of harness h. */
  bin(h: string): Promise<string> {
    void h;
    throw new Error('unimplemented: ExecRunner.bin');
  }

  /**
   * Go innerArgv: the harness argv (binary first). claude: `-p`, D1c's isolation args, stream-json with
   * --include-partial-messages, the model, the effort, the TaskClaudeTools flags — an unusable settings.json in
   * claudeConfigDir rejects; pi: `-p --mode json --no-session --tools <TaskPiTools> --model <m>` and the effort.
   */
  innerArgv(c: Candidate): Promise<string[]> {
    void c;
    throw new Error('unimplemented: ExecRunner.innerArgv');
  }

  /**
   * Go command: one run's harness process, built but not started — argv, working directory and the environment
   * (stepEnv over the station's: PF_TASK_ID, PF_DAEMON_ID, PF_DAEMON_SOCKET, PI_CODING_AGENT_DIR, the scratch pair,
   * PF_TASK_TOKEN = dispatchSecret, NODE_COMPILE_CACHE; claude adds D1c's isolation env). The prompt is the stdin.
   */
  command(spec: RunSpec, dispatchSecret: string): Promise<HarnessCmd> {
    void spec, dispatchSecret;
    throw new Error('unimplemented: ExecRunner.command');
  }

  /** Go Run: one candidate to completion, a token cap, a stuck verdict (StuckError) or the signal's end. */
  run(signal: AbortSignal, spec: RunSpec, progress?: ((tokens: number) => void) | null): Promise<RunOutcome> {
    void signal, spec, progress;
    throw new Error('unimplemented: ExecRunner.run');
  }
}
