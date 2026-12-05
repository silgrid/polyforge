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

import { access, constants, realpath, stat } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import type { protocol } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import { candidateString, effortArgs, of as harnessOf, type Candidate } from '@polyforge/pf-core/harness';
import { EnvScratchDir, EnvScratchRawDir } from '@polyforge/pf-core/layout';
import { attachOnce, type Stdio } from '@polyforge/harness/frame';
import { contextFoldHarness, newClaude, newContextTracker, newPi, newStreamParser, supportsUsage } from '@polyforge/harness/parse';
import { stepEnv } from '../runtime/proc/index.ts';
import {
  EnvNodeCompileCache, claudeIsolationArgs, claudeIsolationEnv, claudeToolArgs, readClaudeSettingsEnv, startHarness,
  withEnv, type Derivation, type HarnessCmd,
} from '../runtime/spawn/index.ts';
import type { TokenIssuer } from '../seams/token.ts';
import { contextUsage, newContextReader } from '../sessionjsonl/index.ts';
import { Link, fillDefaults, judgeTask, silenceFor, type Cause, type Defaults, type StepDead } from '../supervise/index.ts';
import { EnvTaskToken } from '../token/index.ts';

/** Go's harness names (common/harness). */
const harnessClaude = 'claude';
const harnessPi = 'pi';

/** Go's cmd.WaitDelay and the teardown bound of a killed run: the group gets SIGTERM, then SIGKILL after this. */
const terminateBoundMs = 5_000;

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

/** The exit facts of one failed run the classifier reads — the ones a step's death carries (G9FIX). */
export interface RunExitFacts {
  exitCode: number;
  signal: string;
  stderrTail: string;
  /** the harness's last error texts (its exit record's, then its stream's), "" when none */
  lastErrors: string[];
  turnError: boolean;
  turnOK: boolean;
}

/**
 * RunFailure (G9FIX): a run that ended without a usable result, with the failure class the step's own classifier
 * gave its exit facts (the station's ExecRunnerOptions.classify: the driver loop's classifyExitFacts, the Host's added
 * patterns included; "" with none bound). The manager walks the candidates by it (supervise/failover.ts): a
 * transient class retries the same candidate, anything else moves on.
 */
export class RunFailure extends PfError {
  readonly failureCause: string;

  constructor(message: string, failureCause: string) {
    super('', message);
    this.name = 'RunFailure';
    this.failureCause = failureCause;
  }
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
export async function resolveBin(bin: string, path: string = process.env.PATH ?? ''): Promise<string> {
  if (bin === '') return bin;
  const found = await lookPath(bin, path);
  if (found !== '') bin = found;
  return realpath(bin).catch(() => bin);
}

/** Go exec.LookPath on Unix: a name with a slash is tried as is; else each PATH entry in order (a relative hit is refused, ErrDot). */
async function lookPath(file: string, path: string): Promise<string> {
  if (file.includes('/')) return (await isExecutable(file)) ? file : '';
  for (const entry of path.split(delimiter)) {
    const dir = entry === '' ? '.' : entry;
    const p = join(dir, file);
    if (await isExecutable(p)) return dir.startsWith('/') ? p : '';
  }
  return '';
}

async function isExecutable(p: string): Promise<boolean> {
  const st = await stat(p).catch(() => null);
  if (st === null || st.isDirectory() || (st.mode & 0o111) === 0) return false;
  return access(p, constants.X_OK).then(() => true, () => false);
}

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
  /**
   * classifies a failed run's exit facts into the step's failure cause (G9FIX: the station binds the driver's one
   * classifier, the driver loop's classifyExitFacts, over the Host's live added patterns); null = unclassified ("")
   */
  classify?: ((f: RunExitFacts) => string) | null;
}

const noResult = (): RunResult => ({ report: '', tokens: 0, tokenCapped: false });

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Go's `start <bin>: <err>` of a harness that could not be started, its cause in os/exec's words: a missing path is
 * fork/exec's ENOENT, a bare name off PATH exec's not-found (resolveBin left it unresolved), a denied one EACCES.
 */
function startError(bin: string, err: unknown): PfError {
  let cause: unknown = err;
  while (cause instanceof Error && cause.cause !== undefined && (cause as NodeJS.ErrnoException).code === undefined) cause = cause.cause;
  const code = (cause as NodeJS.ErrnoException | null)?.code;
  let text = errText(cause);
  if (code === 'ENOENT') {
    text = bin.includes('/') ? `fork/exec ${bin}: no such file or directory` : `exec: ${JSON.stringify(bin)}: executable file not found in $PATH`;
  } else if (code === 'EACCES') {
    text = `fork/exec ${bin}: permission denied`;
  }
  return new PfError('', `start ${bin}: ${text}`, undefined, { cause: err });
}

/** Go's cmd.Wait error text of an exit (exit status / signal), "" for a clean exit. */
function waitError(info: { code: number; signal: string }): string {
  if (info.signal !== '') return `signal: ${info.signal}`;
  return info.code === 0 ? '' : `exit status ${info.code}`;
}

/** Go ExecRunner: runs the real harness binaries. */
export class ExecRunner implements Runner {
  readonly options: ExecRunnerOptions;

  constructor(options: ExecRunnerOptions) {
    this.options = options;
  }

  #base(): Readonly<Record<string, string | undefined>> {
    return this.options.baseEnv?.() ?? process.env;
  }

  /** Go bin: the resolved executable of harness h (looked up on the station's PATH). */
  bin(h: string): Promise<string> {
    const path = this.#base().PATH ?? '';
    if (h === harnessClaude) {
      const b = this.options.claudeBin?.() ?? '';
      return resolveBin(b !== '' ? b : harnessClaude, path);
    }
    return resolveBin(this.options.piBin !== '' ? this.options.piBin : harnessPi, path);
  }

  /**
   * Go innerArgv: the harness argv (binary first). claude: `-p`, D1c's isolation args, stream-json with
   * --include-partial-messages, the model, the effort, the TaskClaudeTools flags — an unusable settings.json in
   * claudeConfigDir rejects; pi: `-p --mode json --no-session --tools <TaskPiTools> --model <m>` and the effort.
   */
  async innerArgv(c: Candidate): Promise<string[]> {
    const h = harnessOf(c.harness);
    const bin = await this.bin(h);
    const effort = effortArgs(c) ?? [];
    if (h === harnessClaude) {
      // the operator's settings.json is still read by the child: one that exists but is unusable refuses the run
      await readClaudeSettingsEnv(this.options.claudeConfigDir);
      // --include-partial-messages (polyforge#72 ruling 14): token deltas stream while the model thinks, so the
      // silence bound judges at token granularity, exactly like a step
      return [bin, '-p', ...claudeIsolationArgs(), '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
        '--include-partial-messages', '--model', c.model, ...effort, ...claudeToolArgs(TaskClaudeTools)];
    }
    return [bin, '-p', '--mode', 'json', '--no-session', '--tools', TaskPiTools, '--model', c.model, ...effort];
  }

  /**
   * Go command: one run's harness process, built but not started — argv, working directory and the environment
   * (stepEnv over the station's: PF_TASK_ID, PF_DAEMON_ID, PF_DAEMON_SOCKET, PI_CODING_AGENT_DIR, the scratch pair,
   * PF_TASK_TOKEN = dispatchSecret, NODE_COMPILE_CACHE; claude adds D1c's isolation env). The prompt is the stdin.
   */
  async command(spec: RunSpec, dispatchSecret: string): Promise<HarnessCmd> {
    const [bin, ...args] = await this.innerArgv(spec.candidate);
    const o = this.options;
    const additions: Record<string, string> = { PF_TASK_ID: spec.taskID, PF_DAEMON_ID: o.daemonID };
    if (o.socketPath !== '') additions.PF_DAEMON_SOCKET = o.socketPath;
    if (o.piAgentDir !== '') additions.PI_CODING_AGENT_DIR = o.piAgentDir;
    // the station-determined scratch directories (polyforge#121): an inherited copy never passes stepEnv
    if (spec.scratchTaskDir !== '') additions[EnvScratchDir] = spec.scratchTaskDir;
    if (spec.scratchRawDir !== '') additions[EnvScratchRawDir] = spec.scratchRawDir;
    additions[EnvTaskToken] = dispatchSecret;
    if (o.nodeCompileCacheDir) additions[EnvNodeCompileCache] = o.nodeCompileCacheDir;
    let env = stepEnv({ base: this.#base(), additions, secrets: o.envSecrets?.() ?? [] });
    if (harnessOf(spec.candidate.harness) === harnessClaude) env = withEnv(env, claudeIsolationEnv());
    return { bin: bin!, args, cwd: spec.workDir, env };
  }

  /**
   * Go Run: one candidate to completion, a token cap, a stuck verdict (StuckError) or the signal's end. The stdout
   * records feed the usage parser (the cap), the supervision translator + tracker (rules 0/2/3, judged on a ticker
   * beside the run) and the context tracker; a cap or a verdict kills the process group.
   */
  async run(signal: AbortSignal, spec: RunSpec, progress?: ((tokens: number) => void) | null): Promise<RunOutcome> {
    const h = harnessOf(spec.candidate.harness);
    const c = spec.candidate;
    if (!supportsUsage(h)) {
      return { result: noResult(), err: new PfError('', `candidate ${candidateString(c)} cannot report token usage, so a task cannot start on it`) };
    }
    if (signal.aborted) return { result: noResult(), err: new PfError('', 'context canceled') };
    const o = this.options;
    // the task token: claims.step = the task id, claims.wi = the work item it serves (E0 F14), one per attempt
    const dispatchSecret = o.tokens.mint({ cell: o.cell, wi: spec.workItem, step: spec.taskID, round: 0, spawnN: spec.attempt, kind: 'task' });
    const revoke = (): void => void o.tokens.revokeDispatch(spec.workItem, spec.taskID, spec.attempt);
    let cmd: HarnessCmd;
    try {
      cmd = await this.command(spec, dispatchSecret);
    } catch (err) {
      revoke();
      return { result: noResult(), err: err instanceof Error ? err : new Error(String(err)) };
    }
    const parser = newStreamParser(h);
    // the context usage: the fold a step session's transcript is read with, over the stream's records (polyforge#230)
    const contexts = newContextTracker(h, newContextReader(contextFoldHarness(h)));
    // the stuck detection: the tracker the step lane's translator feeds, judged beside the run
    const limits = fillDefaults(spec.limits);
    const tracker = new Link('task:' + spec.taskID).tracker(1);
    const translator = h === harnessClaude ? newClaude(tracker) : newPi(tracker);
    const silenceMs = silenceFor(limits, translator.granularity());
    tracker.begin({
      kind: 'step_started', step: 'task', spawnN: 1, model: c.model, harness: h, startedAt: new Date(),
      thresholds: { silenceMs, toolMs: limits.toolMs },
    });
    let capped = false;
    let verdict: StepDead | null = null;
    let d: Derivation<Stdio> | null = null;
    let killRequested = false;
    const kill = (): void => {
      if (d === null) killRequested = true;
      else void d.terminate(terminateBoundMs).catch(() => {});
    };
    const onLine = (line: string): void => {
      parser.feed(line);
      translator.feed(line);
      if (contexts.feed(line) !== null && spec.onContext) {
        spec.onContext(contextUsage(contexts.context(), tracker.snapshot(new Date()).contextWindows));
      }
      progress?.(parser.tokens());
      if (!capped && spec.maxTokens > 0 && parser.tokens() >= spec.maxTokens) {
        capped = true;
        kill();
      }
    };
    try {
      // D1c's detached derivation (setsid, three pipes); no capsule TMPDIR and no spawn journal for a task
      d = await startHarness(cmd, {}, (child) => attachOnce(child, spec.prompt, onLine));
    } catch (err) {
      revoke();
      return { result: noResult(), err: startError(cmd.bin, err) };
    }
    if (killRequested) kill();
    signal.addEventListener('abort', kill, { once: true });
    if (signal.aborted) kill();
    const tickMs = Math.min(1_000, Math.max(50, silenceMs / 4));
    const judge = setInterval(() => {
      const now = new Date();
      const v = judgeTask(tracker.snapshot(now), now);
      if (v === null) return;
      verdict = v;
      clearInterval(judge);
      kill(); // the verdict kills the candidate's process group
    }, tickMs);
    let info;
    try {
      info = await d.frames.exited;
    } finally {
      clearInterval(judge);
      signal.removeEventListener('abort', kill);
      // the dispatch ends with its process: a descendant that outlives it holds a dead token
      revoke();
    }
    const res: RunResult = { report: parser.text(), tokens: parser.tokens(), tokenCapped: capped };
    if (!capped && !signal.aborted && verdict !== null) {
      const v: StepDead = verdict;
      return { result: res, err: new StuckError(v.cause, v.evidence) };
    }
    if (capped || signal.aborted) return { result: res, err: null };
    const werr = waitError(info);
    let failed = '';
    if (werr !== '') {
      const detail = info.stderrTail;
      failed = detail !== '' ? `${cmd.bin} failed: ${werr}: ${detail}` : `${cmd.bin} failed: ${werr}`;
    } else if (res.tokens === 0) {
      failed = `${candidateString(c)} reported no token usage, so the task cannot be measured`;
    }
    if (failed === '') return { result: res, err: null };
    // the step's classification of the same exit facts (G9FIX): which class this failure is
    const snap = tracker.snapshot(new Date());
    const cause = o.classify
      ? o.classify({
        exitCode: info.code, signal: info.signal, stderrTail: info.stderrTail, lastErrors: [snap.exit?.lastError ?? '', snap.lastError],
        turnError: snap.turnError, turnOK: snap.turnEnded && !snap.turnError,
      })
      : '';
    return { result: res, err: new RunFailure(failed, cause) };
  }
}
