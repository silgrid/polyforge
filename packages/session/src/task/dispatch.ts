import { claudeIsolationEnv } from '@polyforge/contract/host';
// The task protocol is one prompt through EOF, not a resident session. The caller owns the attempt's token.

import { realpath } from 'node:fs/promises';
import type { protocol } from '../../../contract/index.ts';
import { PfError, lookPath, startErrorText } from '@polyforge/kernel';
import { harnessFacts, isCandidateHarness, type CandidateHarness } from '@polyforge/contract';
import { useRefusal, type HarnessFactsTable } from '../harness/registry.ts';
import { candidateString, effortArgs, type Candidate } from '../harness/index.ts';
import { EnvScratchDir, EnvScratchRawDir } from '@polyforge/workspace';
import { attachOnce, type Stdio } from '../frame/index.ts';
import { AgyTaskTranslator, ClaudeTranslator, PiTranslator, StreamParser, supportsUsage, type Translator } from '../parse/index.ts';
import { claudeAccount, withClaudeSettings } from '../claude-account.ts';
import { launchEnvironment } from '../driver.ts';
import { recordPage, type Row } from '../model/index.ts';
import {
  EnvNodeCompileCache, claudeIsolationArgs, claudeToolArgs, readClaudeSettingsEnv, startHarness,
  withEnv, type Derivation, type HarnessCmd,
} from '../runtime/spawn/index.ts';
import { contextUsage, ContextReader } from '../sessionjsonl/index.ts';
import { Tracker, fillDefaults, judgeTask, silenceFor, type Cause, type Defaults, type StepDead } from '../supervise/index.ts';
import { EnvTaskToken, type TokenIssuer } from '@polyforge/identity';

/** Go's harness names (common/harness). */
const harnessClaude = 'claude';
const harnessPi = 'pi';
const harnessAntigravity = 'antigravity';
const sessionOnlyTaskProtocols = new Set(['acp']);

/** ACP-family protocols are session protocols; a task never reuses their session decoding. */
export function taskProtocolRefusal(harness: string): string | undefined {
  return sessionOnlyTaskProtocols.has(harness) ? `task does not support ${harness}: ACP session decoding is not reused for tasks` : undefined;
}

type TaskHarness = CandidateHarness | typeof harnessAntigravity;
function taskHarness(name: string): TaskHarness {
  const id = name === '' ? harnessPi : name;
  const refusal = taskProtocolRefusal(id);
  if (refusal) throw new PfError('', refusal);
  if (id === harnessAntigravity) return id;
  if (!isCandidateHarness(id)) throw new PfError('', `Unsupported task harness: ${name}`);
  return id;
}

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
  rows?: Row[];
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
  if (found !== null) bin = found;
  return realpath(bin).catch(() => bin);
}

/** Go ExecRunner's fields: what the station wires (E6) — the binaries, the step agent dir, its identity and the token issuer. */
export interface ExecRunnerOptions {
  /** --pi-bin; "" = `pi` on the station's PATH */
  piBin: string;
  /** Test-injected harness facts; production uses the closed set from @polyforge/contract. */
  facts?: HarnessFactsTable;
  /** the live --claude-bin; null or "" = `claude` on the station's PATH */
  claudeBin?: (() => string) | null;
  /** Internal agy command; null or "" = `agy` on the station's PATH */
  agyBin?: (() => string) | null;
  /** the claude config dir whose settings.json a claude run pre-checks (D1c claudeConfigDir()) */
  claudeConfigDir: string;
  /** the host's state directory: which Claude Code account is in use */
  state: string;
  /** pi's station-owned step agent dir (D1c stepAgentDir(cfg)): PI_CODING_AGENT_DIR */
  piAgentDir: string;
  /** PF_DAEMON_ID */
  daemonID: string;
  /** PF_DAEMON_SOCKET ("" = none) */
  socketPath: string;
  /** the Cell the task runs on: the token's claims.cell */
  hub: string;
  /** mints the per-attempt task token (PF_TASK_TOKEN) and revokes it when the process is gone */
  tokens: TokenIssuer;
  /** configured secret values stepEnv drops from the inherited environment (runtime Config.envSecrets) */
  envSecrets?: (() => readonly string[]) | null;
  /** NODE_COMPILE_CACHE for the task agent (G7 a; D1c nodeCompileCacheDir(dataDir)); "" = not set */
  nodeCompileCacheDir?: string;
  /** the station's environment stepEnv filters (default process.env) */
  baseEnv?: (() => Readonly<Record<string, string | undefined>>) | null;
  /** the owner's Pi variables a pi task carries under the names below (runtime Config.piEnv); unset, none */
  piEnv?: (() => Readonly<Record<string, string>>) | null;
  /** the registered workspace paths for sub-agent worktree isolation (PF_STATION_WORKSPACES); unset, absent */
  workspaceRoots?: (() => readonly string[]) | null;
  /**
   * classifies a failed run's exit facts into the step's failure cause (G9FIX: the station binds the driver's one
   * classifier, the driver loop's classifyExitFacts, over the Host's live added patterns); null = unclassified ("")
   */
  classify?: ((f: RunExitFacts) => string) | null;
}

const noResult = (): RunResult => ({ report: '', tokens: 0, tokenCapped: false });

/**
 * Go's `start <bin>: <err>` of a harness that could not be started, its cause in os/exec's words: a missing path is
 * fork/exec's ENOENT, a bare name off PATH exec's not-found (resolveBin left it unresolved), a denied one EACCES.
 */
function startError(bin: string, err: unknown): PfError {
  let cause: unknown = err;
  while (cause instanceof Error && cause.cause !== undefined && (cause as NodeJS.ErrnoException).code === undefined) cause = cause.cause;
  return new PfError('', `start ${bin}: ${startErrorText(bin, cause)}`, undefined, { cause: err });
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
    const id = taskHarness(h);
    switch (id) {
      case harnessClaude: {
        const b = this.options.claudeBin?.() ?? '';
        return resolveBin(b !== '' ? b : harnessClaude, path);
      }
      case harnessPi:
        return resolveBin(this.options.piBin !== '' ? this.options.piBin : harnessPi, path);
      case harnessAntigravity: {
        const b = this.options.agyBin?.() ?? '';
        return resolveBin(b !== '' ? b : 'agy', path);
      }
      default: {
        const unhandled: never = id;
        return Promise.reject(new PfError('', `Unsupported task harness: ${String(unhandled)}`));
      }
    }
  }

  /**
   * Go innerArgv: the harness argv (binary first). claude: `-p`, D1c's isolation args, stream-json with
   * --include-partial-messages, the model, the effort, the TaskClaudeTools flags — an unusable settings.json in
   * claudeConfigDir rejects; pi: `-p --mode json --no-session --tools <TaskPiTools> --model <m>` and the effort.
   */
  async innerArgv(c: Candidate): Promise<string[]> {
    const h = taskHarness(c.harness);
    const bin = await this.bin(h);
    if (h === harnessClaude) await readClaudeSettingsEnv(this.options.claudeConfigDir);
    return [bin, ...taskArgs(c)];
  }

  /**
   * Go command: one run's harness process, built but not started — argv, working directory and the environment
   * (stepEnv over the station's: a pi task's owner variables under PF_TASK_ID, PF_DAEMON_ID, PF_DAEMON_SOCKET, PI_CODING_AGENT_DIR, the scratch pair,
   * PF_TASK_TOKEN = dispatchSecret, NODE_COMPILE_CACHE; claude adds D1c's isolation env). The prompt is the stdin.
   */
  async command(spec: RunSpec, dispatchSecret: string): Promise<HarnessCmd> {
    const [bin, ...args] = await this.innerArgv(spec.candidate);
    const o = this.options;
    const additions: Record<string, string> = { PF_TASK_ID: spec.taskID, PF_DAEMON_ID: o.daemonID };
    if (o.socketPath !== '') additions.PF_DAEMON_SOCKET = o.socketPath;
    if (o.piAgentDir !== '') additions.PI_CODING_AGENT_DIR = o.piAgentDir;
    // the station-determined scratch directories: an inherited copy never passes stepEnv
    if (spec.scratchTaskDir !== '') additions[EnvScratchDir] = spec.scratchTaskDir;
    if (spec.scratchRawDir !== '') additions[EnvScratchRawDir] = spec.scratchRawDir;
    additions[EnvTaskToken] = dispatchSecret;
    if (o.nodeCompileCacheDir) additions[EnvNodeCompileCache] = o.nodeCompileCacheDir;
    if (o.workspaceRoots) additions.PF_STATION_WORKSPACES = JSON.stringify(o.workspaceRoots());
    const env = taskEnvironment(spec.candidate, this.#base(), additions, o.envSecrets?.(),
      taskHarness(spec.candidate.harness) === harnessPi ? o.piEnv?.() : undefined);
    return onAccountInUse(spec.candidate.harness, o.state, { bin: bin!, args, cwd: spec.workDir, env });
  }

  /**
   * Go Run: one candidate to completion, a token cap, a stuck verdict (StuckError) or the signal's end. The stdout
   * records feed the usage parser (the cap), the supervision translator + tracker (rules 0/2/3, judged on a ticker
   * beside the run) and the context tracker; a cap or a verdict kills the process group.
   */
  async run(signal: AbortSignal, spec: RunSpec, progress?: ((tokens: number) => void) | null): Promise<RunOutcome> {
    const c = spec.candidate;
    const raw = c.harness === '' ? harnessPi : c.harness;
    const sessionRefusal = taskProtocolRefusal(raw);
    if (sessionRefusal) return { result: noResult(), err: new PfError('', sessionRefusal) };
    const facts = this.options.facts ?? harnessFacts;
    const known = typeof raw === 'string' && Object.hasOwn(facts, raw);
    if (!known || !supportsUsage(raw, facts)) {
      return { result: noResult(), err: new PfError('', `candidate ${candidateString(c)} cannot report token usage, so a task cannot start on it`) };
    }
    const taskRefusal = useRefusal(raw, 'task', facts);
    if (taskRefusal) {
      return { result: noResult(), err: new PfError('', `candidate ${candidateString(c)}: ${taskRefusal}`) };
    }
    if (signal.aborted) return { result: noResult(), err: new PfError('', 'context canceled') };
    const o = this.options;
    // the task token: claims.step = the task id, claims.wi = the work item it serves (E0 F14), one per attempt
    const dispatchSecret = o.tokens.mint({ cell: o.hub, wi: spec.workItem, step: spec.taskID, round: 0, spawnN: spec.attempt, kind: 'task' });
    try {
      const cmd = await this.command(spec, dispatchSecret);
      return await runTask(signal, spec, cmd, progress, o.classify);
    } catch (err) {
      return { result: noResult(), err: err instanceof Error ? err : new Error(String(err)) };
    } finally {
      o.tokens.revokeDispatch(spec.workItem, spec.taskID, spec.attempt);
    }
  }
}

export function taskArgs(c: Candidate): string[] {
  const model = c.model ? ['--model', c.model] : [];
  const effort = effortArgs(c) ?? [];
  const id = taskHarness(c.harness);
  switch (id) {
    case harnessClaude:
      return ['-p', ...claudeIsolationArgs(), '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
        '--include-partial-messages', ...model, ...effort, ...claudeToolArgs(TaskClaudeTools)];
    case harnessPi:
      return ['-p', '--mode', 'json', '--no-session', '--tools', TaskPiTools, ...model, ...effort];
    case harnessAntigravity:
      // 0c task tool restriction remains unverified, so antigravity facts keep task off; this argv is the internal path.
      return ['--input-format', 'stream-json', '--output-format', 'stream-json', ...model, '--no-server', '--disable-slash-commands'];
    default: {
      const unhandled: never = id;
      throw new PfError('', `Unsupported task harness: ${String(unhandled)}`);
    }
  }
}

export function taskEnvironment(c: Candidate, base: NodeJS.ProcessEnv, env: Readonly<Record<string, string>>,
  secrets?: readonly string[], variables?: Readonly<Record<string, string>>) {
  const harness = taskHarness(c.harness);
  // The station's own POLYFORGE_CONFIG_DIR reaches the task's pf as an addition: a task's pf loads the
  // configuration and its identity falls back to config.hub, while stepEnv strips every inherited POLYFORGE_*.
  const configDir = base.POLYFORGE_CONFIG_DIR;
  const additions = { ...(configDir ? { POLYFORGE_CONFIG_DIR: configDir } : {}), ...env };
  const filtered = launchEnvironment(harness, { kind: 'task', env: additions, secrets }, base, variables);
  switch (harness) {
    case harnessClaude: return withEnv(filtered, claudeIsolationEnv());
    case harnessPi: return filtered;
    case harnessAntigravity: return filtered;
    default: {
      const unhandled: never = harness;
      throw new PfError('', `Unsupported task harness: ${String(unhandled)}`);
    }
  }
}

/** A task of `harness` on the account in use; any other harness's as it is. */
export function onAccountInUse(harness: string, state: string, cmd: HarnessCmd): HarnessCmd {
  if (harness !== harnessClaude) return cmd;
  const { env, settings } = claudeAccount(state);
  return { ...cmd, args: withClaudeSettings(cmd.args, settings), env: { ...cmd.env, ...env } };
}

type Attempt = Pick<RunSpec, 'candidate' | 'prompt' | 'maxTokens' | 'taskID' | 'limits' | 'onContext'>;

export async function runTask(signal: AbortSignal, spec: Attempt, cmd: HarnessCmd,
  progress?: ((tokens: number) => void) | null, classify?: ExecRunnerOptions['classify']): Promise<RunOutcome> {
    const c = spec.candidate;
    const h = taskHarness(c.harness);
    const parser = new StreamParser(h);
    const contexts = new ContextReader(h);
    // the stuck detection: the tracker the step lane's translator feeds, judged beside the run
    const limits = fillDefaults(spec.limits);
    const tracker = new Tracker(1);
    let translator: Translator;
    switch (h) {
      case harnessClaude: translator = new ClaudeTranslator(tracker); break;
      case harnessPi: translator = new PiTranslator(tracker); break;
      case harnessAntigravity: translator = new AgyTaskTranslator(tracker); break;
      default: {
        const unhandled: never = h;
        throw new PfError('', `Unsupported task harness: ${String(unhandled)}`);
      }
    }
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
      const context = contexts.feed(line);
      if (context !== null && spec.onContext) {
        spec.onContext(contextUsage(context, tracker.snapshot(new Date()).contextWindows));
      }
      progress?.(parser.tokens());
      if (!capped && spec.maxTokens > 0 && parser.tokens() >= spec.maxTokens) {
        capped = true;
        kill();
      }
    };
    const input = h === harnessAntigravity
      ? `${JSON.stringify({ event: 'user', message: { content: spec.prompt } })}\n` : spec.prompt;
    try {
      d = await startHarness(cmd, child => attachOnce(child, input, onLine));
    } catch (err) {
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
    }
    const res: RunResult = { report: parser.text(), tokens: parser.tokens(), tokenCapped: capped };
    const { rows } = recordPage({
      messages: [{ role: 'user', content: [{ type: 'text', text: spec.prompt }] },
        { role: 'assistant', content: [{ type: 'text', text: res.report }] }],
      entryIds: ['prompt', 'report'], hasMore: false,
    });
    if (!capped && !signal.aborted && verdict !== null) {
      const v: StepDead = verdict;
      return { result: res, rows, err: new StuckError(v.cause, v.evidence) };
    }
    if (capped || signal.aborted) return { result: res, rows, err: null };
    const werr = waitError(info);
    let failed = '';
    if (werr !== '') {
      const detail = info.stderrTail;
      failed = detail !== '' ? `${cmd.bin} failed: ${werr}: ${detail}` : `${cmd.bin} failed: ${werr}`;
    } else if (parser.error() !== '') {
      failed = `${cmd.bin} failed: ${parser.error()}`;
    } else if (res.tokens === 0) {
      failed = `${candidateString(c)} reported no token usage, so the task cannot be measured`;
    }
    if (failed === '') return { result: res, rows, err: null };
    // the step's classification of the same exit facts (G9FIX): which class this failure is
    const snap = tracker.snapshot(new Date());
    const cause = classify
      ? classify({
        exitCode: info.code, signal: info.signal, stderrTail: info.stderrTail, lastErrors: [snap.exit?.lastError ?? '', snap.lastError],
        turnError: snap.turnError, turnOK: snap.turnEnded && !snap.turnError,
      })
      : '';
    return { result: res, rows, err: new RunFailure(failed, cause) };
}
