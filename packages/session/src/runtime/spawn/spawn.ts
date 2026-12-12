// spawn.ts — Go: internal/polyforge/runtime/spawn.go (polyforge#286 dev.29 D1c, TS-SPLIT F22): the step-process
// derivation of the pi harness and what both step spawners share — the detached (setsid) start with its own
// pipes, the birth stamp and the identity journal before the spawn answers, the per-dispatch token, the initial
// prompt, the owner-message ids and the teardown.
//
// Ownership (HX2 interface §0/§3): the frames — stdin framing, the response/lifecycle pairing, the turn state,
// the stdout reader and the stderr tail, the exit report — are packages/session/src/frame's; the environment is
// D1b's stepEnv (allow-list, then the PF_* strip and the secret-value strip, then the additions); the /proc proofs
// and the group kill are D1b's runtime/proc. This file binds them into a spawn.Handle.
//
// Not ported (TS-SPLIT §9.1, HX2 §3): the frame internals of Go's proc (readStdout, copyStderr, pipeReader,
// tailBuffer, classify, observeResponse/Lifecycle — HX2), the test seams afterHarnessStartFn / tailWriteHook /
// afterEmptyStderrRead (E-8), clipAgentText (E-7), envSanitizer/SanitizedEnv (D1b stepEnv replaces them).

import { spawn as spawnChild, type ChildProcess } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import type { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { EnvStepAccess, compileStep } from '../../access/index.ts';
import { StderrDrainMs, attachPi, type ClaudeFrames, type PiFrames, type Stdio } from '../../frame/index.ts';
import { createPiSelfCheck, type PiSelfCheck } from '../../picompat/index.ts';
import { PfError, WrappedError, asError, errorText } from '@polyforge/kernel';
import * as harness from '../../harness/index.ts';
import type { Delivery, ExitInfo } from '../../index.ts';
import { StderrIncompleteNote, messageText, piSubagents, type Capability, type ExitReporter, type Handle, type Message, type Messenger, type Params, type Spawner, type TurnReporter } from '../../spawn/index.ts';
import { EnvStepToken, type TokenIssuer } from '../../../../pf-engine/src/token/index.ts';
import {
  groupProvableOurs, killGroup, linkStepTMP, ownerEnv, processStartStamp, rootIdentityHolds, stepEnv, stepEnvAdditions, stepTMPDir,
  stepTMPLink, stepToolWindowMs, type StepEnvParams,
} from '../proc/index.ts';
import type { Config } from '../../../../pf-engine/src/runtime/state/index.ts';
import { PiDispatchError, PiReasonInvalidParam, PiReasonResources, piCheckRefusal } from './picompat.ts';
import { piSessionDir } from './pitranscript.ts';
import {
  EnvNodeCompileCache, nodeCompileCacheDir, refreshStepAgentDir, stepAgentDir, stepAgentSessionsDir,
  validateEmbeddedStepAgentDir,
} from './stepagentdir.ts';
import { toolWindowEnv } from './toolwindow.ts';

/**
 * Go: piIsolationFlags — the WI-agent birth isolation profile (no global skills, context files or prompt templates;
 * no approval prompts). --no-extensions is deliberately absent: the step agent directory's two daemon-owned
 * extensions (subagent, guard) load by pi's auto-discovery.
 */
export const piIsolationFlags: readonly string[] = Object.freeze([
  '--no-skills',
  '--no-context-files',
  '--no-prompt-templates',
  '--no-approve',
]);

/**
 * One built derivation (Go: the *exec.Cmd buildCmd answers, before Start): the binary, its argv after argv[0], the
 * working directory and the WHOLE environment (stepEnv's result — the dispatch token included, so this value is
 * never logged, persisted or put into an error).
 */
export interface HarnessCmd {
  bin: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

/** What a step spawner needs besides the runtime Config. */
export interface SpawnerOptions {
  /** Mints the dispatch token every derivation carries as PF_STEP_TOKEN (K0 F4), and revokes it when the process is gone. */
  tokens: TokenIssuer;
  /** The Cell this runtime serves (the token's claims.cell; E0 routes a token-bearing request to it). */
  cell: string;
}

/**
 * Go: piSpawner — the production spawner of the pi harness. It holds the runtime Config by reference: fields are
 * read at spawn time, so a field bound after assembly is seen.
 */
export class PiSpawner implements Spawner {
  readonly cfg: Config;
  readonly opts: SpawnerOptions;

  constructor(cfg: Config, opts: SpawnerOptions) {
    this.cfg = cfg;
    this.opts = opts;
  }

  /** The Pi extension self-check over this spawner's step agent directory (Go's process-wide verdict cache). */
  #selfCheck: { root: string; check: PiSelfCheck } | null = null;

  /** Go: bin — cfg.piBin, else "pi" (the --pi-bin injection point). */
  bin(): string {
    return this.cfg.piBin || 'pi';
  }

  /**
   * Go: buildCmd — one derivation's argv/env/cwd, not started: `--mode rpc`, the isolation flags, `--session <path>`
   * on a resume, `--model` when pinned, the effort argv; cwd = the capsule; env = stepEnv over cfg.baseEnv (else
   * process.env) with the owner's Pi variables (cfg.piEnv, ownerEnv) under PF_WI_ID, PF_DAEMON_ID, PF_TOOL_WINDOW_MS, the step env additions, PF_DAEMON_SOCKET,
   * PI_CODING_AGENT_DIR / PI_CODING_AGENT_SESSION_DIR and NODE_COMPILE_CACHE (a real runtime: cfg.dataDir set),
   * PF_STEP_ACCESS (the step's compiled access, when it has something to enforce) and PF_STEP_TOKEN = dispatchSecret.
   * Rejects an access the capsule path cannot carry.
   */
  async buildCmd(p: Params, dispatchSecret: string): Promise<HarnessCmd> {
    const cfg = this.cfg;
    // the step guard's input (undeclared, or nothing pi can enforce: no variable)
    const access = compileStep(p.access, 'pi', { capsuleDir: p.capsuleDir ?? '' }).env;
    const bin = this.bin();
    // the environment the station hands the runtime (~/.local/bin first on its PATH), else this process's
    const base = cfg.baseEnv?.() ?? process.env;
    const args = ['--mode', 'rpc', ...piIsolationFlags];
    if (p.resume) args.push('--session', p.transcriptPath ?? '');
    // the candidate ids are provider-qualified "<provider>/<model>", the form the harness's --model accepts
    if (p.model) args.push('--model', p.model);
    // polyforge#176: the effort rides --thinking (never the --model "<id>:<level>" shorthand)
    if (p.effort) args.push(...(harness.effortArgs({ harness: harness.Pi, model: '', effort: p.effort }) ?? []));
    const additions: Record<string, string> = {
      // the owner's Pi variables (设置 › Harness › 环境变量), under every name below
      ...ownerEnv(cfg.piEnv?.()),
      // the layer-4 cleanup marker pair (both halves: a station never reaps another's step for the same WI)
      PF_WI_ID: p.workItemID ?? '',
      PF_DAEMON_ID: cfg.machineID ?? '',
      // the station's tool rule — the step's own window when its lane declares one
      ...toolWindowEnv(stepToolWindowMs(cfg, stepEnvParams(p))),
      ...await stepEnvAdditions(cfg, stepEnvParams(p), bin, base.PATH),
    };
    if (cfg.daemonSocket) additions.PF_DAEMON_SOCKET = cfg.daemonSocket;
    // addendum 2 (owner ruling A): the dedicated step agent directory and the capsule's own session store; only a
    // real runtime (a data dir) redirects — a bare Config has no directory to own
    if (cfg.dataDir) {
      additions.PI_CODING_AGENT_DIR = stepAgentDir(cfg);
      additions.PI_CODING_AGENT_SESSION_DIR = await piSessionDir(stepAgentSessionsDir(cfg), p.capsuleDir ?? '');
      additions[EnvNodeCompileCache] = nodeCompileCacheDir(cfg.dataDir);
    }
    if (access !== undefined) additions[EnvStepAccess] = access;
    additions[EnvStepToken] = dispatchSecret;
    return {
      bin,
      args,
      cwd: p.capsuleDir ?? '',
      env: stepEnv({ base, additions, secrets: cfg.envSecrets ?? [] }),
    };
  }

  /**
   * Go: piDispatchCapability — the startup gate: pi_subagents empty/off refreshes the step agent directory and runs
   * no pi command; on requires the data dir, the refreshed and validated directory and the Pi extension self-check
   * (HX2 createPiSelfCheck); every failure rejects with a PiDispatchError of its class; an invalid value first.
   */
  async piDispatchCapability(signal: AbortSignal, p: Params): Promise<Capability> {
    const cfg = this.cfg;
    let enabled: boolean;
    try {
      enabled = piSubagents(p.params ?? null);
    } catch (err) {
      throw new PiDispatchError({ kind: PiReasonInvalidParam, detail: errorText(err), cause: err });
    }
    if (!enabled) {
      if (cfg.dataDir) await refreshStepAgentDir(cfg);
      return { piSubagents: false };
    }
    if (!cfg.dataDir) {
      throw new PiDispatchError({
        kind: PiReasonResources,
        detail: 'embedded resource validation failed: the daemon owns no step agent directory (no data dir)',
        stage: 'resources',
      });
    }
    try {
      await refreshStepAgentDir(cfg);
    } catch (err) {
      throw new PiDispatchError({ kind: PiReasonResources, detail: 'embedded resource validation failed: ' + errorText(err), stage: 'resources', cause: err });
    }
    const dir = stepAgentDir(cfg);
    try {
      await validateEmbeddedStepAgentDir(dir);
    } catch (err) {
      if (asError(err, PiDispatchError) !== null) throw err;
      throw new PiDispatchError({ kind: PiReasonResources, detail: 'embedded resource validation failed: ' + errorText(err), target: dir, stage: 'resources', cause: err });
    }
    await this.#validatePiCompatibility(signal, dir);
    return { piSubagents: true };
  }

  /**
   * Go: validatePiCompatibility — the Pi extension self-check (HX2) over the step agent directory's two extensions;
   * a failed verdict is the dispatch's PiDispatchError; the caller's own abort outranks every classification.
   */
  async #validatePiCompatibility(signal: AbortSignal, root: string): Promise<void> {
    if (this.#selfCheck === null || this.#selfCheck.root !== root) {
      this.#selfCheck = { root, check: createPiSelfCheck({ set: stepExtensionSet(root), timeoutMs: piCompatTotalBudgetMs }) };
    }
    const bin = this.bin();
    let verdict;
    try {
      verdict = await this.#selfCheck.check.check(bin, signal);
    } catch (err) {
      if (signal.aborted) throw new WrappedError('pi compatibility check: ', signal.reason ?? err);
      throw err;
    }
    if (signal.aborted) throw new WrappedError('pi compatibility check: ', signal.reason);
    if ('reason' in verdict) throw piCheckRefusal(bin, verdict);
  }

  /**
   * Go: Spawn — the gate, the final prompt (built from what the gate verified), the token, the detached start with
   * the journal, then the initial prompt as the `pf-init` command. The process stays resident across turns.
   */
  async spawn(signal: AbortSignal, p: Params): Promise<StepProc> {
    const capability = await this.piDispatchCapability(signal, p);
    // the initial prompt is built AFTER the gate, from what it verified (owner ruling Q3)
    let prompt = p.initialPrompt ?? '';
    if (p.finalPrompt) {
      try {
        prompt = await p.finalPrompt(capability);
      } catch (err) {
        throw new WrappedError("runtime: the dispatch's final prompt could not be built: ", err);
      }
    }
    if (prompt === '') throw new PfError('', 'runtime: spawn without an initial prompt');
    return deriveStep(this.opts, p, (dispatchSecret) => this.buildCmd(p, dispatchSecret),
      (child) => attachPi(child, (_record, line) => p.onRecord?.(line), frameOptions(p)),
      (frames) => frames.send({ id: 'pf-init', type: 'prompt', message: prompt }));
  }
}

/** Go: piCompatTotalBudget — the compatibility gate's one budget (owner rulings 2026-11-22 Q5/D5). */
const piCompatTotalBudgetMs = 10_000;

/**
 * The step agent directory's extensions as the self-check loads them: the subagent tool and the guard, both
 * without a handshake (HX2 §4: "Pi loaded it and answered" is the proof).
 */
function stepExtensionSet(root: string) {
  return {
    root,
    extensions: [
      { id: 'subagent', entry: 'extensions/subagent/index.ts', tools: ['subagent'], handshake: false },
      { id: 'guard', entry: 'extensions/guard/index.ts', tools: [], handshake: false },
    ],
  };
}

/** The part of Params stepEnvAdditions reads, its params as the record D1b's StepEnvParams takes. */
export function stepEnvParams(p: Params): StepEnvParams {
  return {
    capsuleDir: p.capsuleDir,
    laneDir: p.laneDir,
    round: p.round,
    stepID: p.stepID,
    spawnN: p.spawnN,
    params: p.params ? Object.fromEntries(p.params) : null,
    toolWindowMs: p.toolWindowMs,
    model: p.model,
    harness: p.harness,
  };
}

/** The frame options every step process gets: onExit, Go's stderr mirror (the station's own stderr). */
export function frameOptions(p: Params): { onExit: Params['onExit']; stderrMirror: Writable } {
  return { onExit: p.onExit ?? null, stderrMirror: process.stderr };
}

/**
 * The derivation both step spawners share once their own gate passed: mint the dispatch token, build the command
 * with it, start it detached with the journal, write the initial prompt (a failure tears the process down,
 * injectionFailed), and revoke the token on every failure and when the process is gone.
 */
export async function deriveStep<F extends PiFrames | ClaudeFrames>(
  opts: SpawnerOptions,
  p: Params,
  build: (dispatchSecret: string) => Promise<HarnessCmd>,
  attach: (child: ChildProcess) => F,
  inject: (frames: F) => Promise<void>,
): Promise<StepProc> {
  const wi = p.workItemID ?? '';
  const step = p.stepID ?? '';
  const spawnN = p.spawnN ?? 0;
  const dispatchSecret = opts.tokens.mint({ cell: opts.cell, wi, step, round: p.round ?? 0, spawnN, kind: 'step' });
  const revoke = (): void => void opts.tokens.revokeDispatch(wi, step, spawnN);
  let d: Derivation<F>;
  try {
    d = await startHarness(await build(dispatchSecret), p, attach);
  } catch (err) {
    revoke();
    throw err;
  }
  // the dispatch ends with its process: a descendant that outlives it holds a dead token
  void d.frames.exited.then(revoke);
  try {
    await inject(d.frames);
  } catch (err) {
    throw await injectionFailed(d, err);
  }
  return new StepProc(d, spawnN);
}

/**
 * A started harness process (Go: the part of *proc startHarness owns): the node child — its own session and
 * process-group leader (setsid, no controlling terminal), stdio pipes — the frames attached to it before the event
 * loop turned, and its birth stamp (the kernel's start time, read before anything awaited the exit).
 */
export interface Derivation<F extends Stdio> {
  readonly child: ChildProcess;
  readonly pid: number;
  /** The kernel birth stamp (RFC3339Nano UTC, D1b processStartStamp) the journal and every teardown proof use. */
  readonly startedAt: string;
  readonly frames: F;
  /** Whether node has reaped the child (its pid, and so its pgid, may be reused from then on). */
  reaped(): boolean;
  /**
   * Go: proc.Terminate — closes stdin first (the harness's orderly shutdown request), then kills the whole group:
   * directly while the leader is unreaped (the group is ours by construction), and after the reap only when the
   * recorded identity and the group's provenance still prove it this dispatch's (D1b rootIdentityHolds,
   * groupProvableOurs); rejects (PfError) when a proof fails or the group survives boundMs.
   */
  terminate(boundMs: number): Promise<void>;
}

/**
 * Go: startHarness — the detached derivation primitive both step spawners and the task runner (E8) use: creates
 * the step TMPDIR (p.capsuleDir set), spawns cmd with `detached: true` and three pipes, calls attach(child)
 * synchronously (no exit or output can be missed), stamps the birth, then runs p.journal(pid, startedAt) before
 * answering — a journal failure tears the fresh process down and rejects. A start failure rejects with
 * "runtime: harness start failed: …".
 */
export async function startHarness<F extends Stdio>(
  cmd: HarnessCmd,
  p: Pick<Params, 'capsuleDir' | 'journal'>,
  attach: (child: ChildProcess) => F,
): Promise<Derivation<F>> {
  if (p.capsuleDir) {
    try {
      await mkdir(stepTMPDir(p.capsuleDir), { recursive: true, mode: 0o755 });
    } catch (err) {
      throw new WrappedError('runtime: create step TMPDIR: ', err);
    }
    if (cmd.env.TMPDIR === stepTMPLink(p.capsuleDir) && !(await linkStepTMP(p.capsuleDir))) cmd.env.TMPDIR = stepTMPDir(p.capsuleDir);
  }
  // setsid (detached): the child leads its own session and process group — the cleanup layers collect a step and
  // its command children by the group — and has no controlling terminal (a step inheriting the station's pty hung on
  // an interactive shell or a /dev/tty prompt); stdin is the dispatch's command channel, stdout/stderr its pipes
  let child: ChildProcess;
  try {
    child = spawnChild(cmd.bin, cmd.args, { cwd: cmd.cwd || undefined, env: cmd.env, stdio: 'pipe', detached: true });
  } catch (err) {
    throw new WrappedError('runtime: harness start failed: ', err);
  }
  // a refused spawn (no such binary or cwd) reports itself on the next tick; attach (and its listeners) first
  const failed = child.pid === undefined ? new Promise<unknown>((resolve) => child.once('error', resolve)) : null;
  let frames: F;
  try {
    frames = attach(child);
  } catch (err) {
    // nothing can read or end the process now: it never outlives this refusal
    if (child.pid !== undefined) await killGroup(child.pid, 5_000).catch(() => {});
    throw err;
  }
  if (failed !== null) throw new WrappedError('runtime: harness start failed: ', await failed);
  const pid = child.pid!;
  // the kernel's birth record, read before anything awaited the exit: the identity every teardown proof checks
  const startedAt = await processStartStamp(pid);
  const d = newDerivation(child, pid, startedAt, frames);
  // the identity journal before the spawn answers: a crash between the birth and the runtime's persisted record must
  // never leave an undiscoverable orphan; its failure tears the fresh process down
  if (p.journal) {
    try {
      await p.journal(pid, startedAt);
    } catch (err) {
      await d.terminate(5_000).catch(() => {});
      throw new WrappedError('runtime: spawn journal failed (process torn down): ', err);
    }
  }
  return d;
}

function newDerivation<F extends Stdio>(child: ChildProcess, pid: number, startedAt: string, frames: F): Derivation<F> {
  // node reaps the child in its exit handling: from then on the pid (and with it the pgid) may be reused
  const reaped = (): boolean => child.exitCode !== null || child.signalCode !== null;
  return {
    child,
    pid,
    startedAt,
    frames,
    reaped,
    async terminate(boundMs: number): Promise<void> {
      // the command channel first: pi reads the EOF as its orderly shutdown, an idle claude exits on it
      frames.closeInput();
      // setsid: the child leads a new session, so it IS the group leader
      if (!reaped()) return killGroup(pid, boundMs);
      const target = { pid, pgid: pid, startedAt };
      if (!await rootIdentityHolds(target)) {
        throw new PfError('', `runtime: step process ${pid} no longer matches its recorded identity (pid reuse); process group not signaled`);
      }
      if (!await groupProvableOurs(target)) {
        throw new PfError('', `runtime: process group ${pid} cannot be proven ours (leader gone, member predates the step); not signaled`);
      }
      return killGroup(pid, boundMs);
    },
  };
}

/**
 * Go: injectionFailed — tears down a harness whose initial prompt could not be written and answers the spawn error,
 * carrying the harness's stderr tail (a harness that died at startup never read the prompt; its stderr is the only
 * explanation, and the driver classifies the failure from it).
 */
export async function injectionFailed(d: Derivation<Stdio>, err: unknown): Promise<Error> {
  await d.terminate(5_000).catch(() => {});
  // the exit is announced once the stdout reader and the stderr copy caught up (or their bounds passed): wait past
  // that bound, so a slow copy still lands here
  const timer = new AbortController();
  await Promise.race([d.frames.exited, sleep(StderrDrainMs + 2_000, undefined, { signal: timer.signal }).catch(() => {})]);
  timer.abort();
  const info = d.frames.exitInfo();
  const note = info.stderrIncomplete ? ' [' + StderrIncompleteNote + ']' : '';
  const prefix = 'runtime: initial prompt injection failed (process torn down): ' + errorText(err);
  const text = info.stderrTail !== '' ? `${prefix}; harness stderr: ${info.stderrTail}${note}` : prefix + note;
  return new PfError('', text, undefined, { cause: err });
}

/**
 * Go: messageCommandID — the id (claude: the stream-json uuid) of the n-th owner message of dispatch spawnN:
 * `pf-msg-<spawnN>-<n>`, unique within the harness session (claude drops a message whose uuid its session holds).
 */
export function messageCommandID(spawnN: number, n: number): string {
  return `pf-msg-${spawnN}-${n}`;
}

/**
 * Go: *proc as the spawn.Handle — one resident step process (pi RPC or claude stream-json) with its optional faces:
 * owner messages (Messenger), the turn state (TurnReporter) and the exit report (ExitReporter).
 */
export class StepProc implements Handle, Messenger, TurnReporter, ExitReporter {
  readonly derivation: Derivation<PiFrames | ClaudeFrames>;
  /** The dispatch's number within its session (every message id carries it). */
  readonly spawnN: number;
  /** Go msgSeq: numbers the owner messages sent through this process. */
  #msgSeq = 0;

  constructor(derivation: Derivation<PiFrames | ClaudeFrames>, spawnN: number) {
    this.derivation = derivation;
    this.spawnN = spawnN;
  }

  /** Settles with the exit report once the process is gone (after onExit); never rejects. */
  get exited(): Promise<ExitInfo> {
    return this.derivation.frames.exited;
  }

  pid(): number {
    return this.derivation.pid;
  }

  startedAt(): string {
    return this.derivation.startedAt;
  }

  /** Go: Alive — not done and the leader answers signal 0. */
  alive(): boolean {
    if (this.done() || this.derivation.reaped()) return false;
    try {
      process.kill(this.derivation.pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  done(): boolean {
    return this.derivation.frames.done();
  }

  /** Go: ExitInfo — the frames' exit report once done, else code -1 and nothing else. */
  exitInfo(): ExitInfo {
    return this.derivation.frames.exitInfo();
  }

  turnRunning(): boolean {
    return this.derivation.frames.turnRunning();
  }

  /**
   * Go: SendMessage — refuses a gone process ("runtime: harness process <pid> is gone"), else steers
   * messageText(m) under messageCommandID(spawnN, n) through the frames (pi: a `prompt` with streamingBehavior
   * "steer"; claude: a stream-json user message awaited through command_lifecycle).
   */
  async sendMessage(signal: AbortSignal, m: Message): Promise<Delivery> {
    if (this.done()) throw new PfError('', `runtime: harness process ${this.derivation.pid} is gone`);
    return this.derivation.frames.steer(signal, messageCommandID(this.spawnN, ++this.#msgSeq), messageText(m));
  }

  /** Go: Terminate — Derivation.terminate. */
  terminate(boundMs: number): Promise<void> {
    return this.derivation.terminate(boundMs);
  }
}
