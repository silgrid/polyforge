// spawn.ts — Go: internal/polyforge/runtime/spawn.go (polyforge#286 dev.29 D1c, TS-SPLIT F22): the step-process
// derivation of the pi harness and what both step spawners share — the detached (setsid) start with its own
// pipes, the birth stamp and the identity journal before the spawn answers, the per-dispatch token, the initial
// prompt, the owner-message ids and the teardown.
//
// Ownership (HX2 interface §0/§3): the frames — stdin framing, the response/lifecycle pairing, the turn state,
// the stdout reader and the stderr tail, the exit report — are @polyforge/harness/frame's; the environment is
// D1b's stepEnv (allow-list, then the PF_* strip and the secret-value strip, then the additions); the /proc proofs
// and the group kill are D1b's runtime/proc. This file binds them into a spawn.Handle.
//
// Not ported (TS-SPLIT §9.1, HX2 §3): the frame internals of Go's proc (readStdout, copyStderr, pipeReader,
// tailBuffer, classify, observeResponse/Lifecycle — HX2), the test seams afterHarnessStartFn / tailWriteHook /
// afterEmptyStderrRead (E-8), clipAgentText (E-7), envSanitizer/SanitizedEnv (D1b stepEnv replaces them).

import type { ChildProcess } from 'node:child_process';
import type { ClaudeFrames, PiFrames, Stdio } from '@polyforge/harness/frame';
import type {
  Capability, Delivery, ExitInfo, ExitReporter, Handle, Message, Messenger, Params, Spawner, TurnReporter,
} from '../../spawn/index.ts';
import type { TokenIssuer } from '../../token/index.ts';
import type { Config } from '../state/index.ts';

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

  /** Go: bin — cfg.piBin, else "pi" (the --pi-bin injection point). */
  bin(): string {
    throw new Error('unimplemented: PiSpawner.bin');
  }

  /**
   * Go: buildCmd — one derivation's argv/env/cwd, not started: `--mode rpc`, the isolation flags, `--session <path>`
   * on a resume, `--model` when pinned, the effort argv; cwd = the capsule; env = stepEnv over the station's
   * process.env with PF_WI_ID, PF_DAEMON_ID, PF_TOOL_WINDOW_MS, the step env additions, PF_DAEMON_SOCKET,
   * PI_CODING_AGENT_DIR / PI_CODING_AGENT_SESSION_DIR and NODE_COMPILE_CACHE (a real runtime: cfg.dataDir set) and
   * PF_STEP_TOKEN = dispatchSecret.
   */
  buildCmd(p: Params, dispatchSecret: string): Promise<HarnessCmd> {
    void p, dispatchSecret;
    throw new Error('unimplemented: PiSpawner.buildCmd');
  }

  /**
   * Go: piDispatchCapability — the startup gate: pi_subagents empty/off refreshes the step agent directory and runs
   * no pi command; on requires the data dir, the refreshed and validated directory and the Pi extension self-check
   * (HX2 createPiSelfCheck); every failure rejects with a PiDispatchError of its class; an invalid value first.
   */
  piDispatchCapability(signal: AbortSignal, p: Params): Promise<Capability> {
    void signal, p;
    throw new Error('unimplemented: PiSpawner.piDispatchCapability');
  }

  /**
   * Go: Spawn — the gate, the final prompt (built from what the gate verified), the token, the detached start with
   * the journal, then the initial prompt as the `pf-init` command. The process stays resident across turns.
   */
  spawn(signal: AbortSignal, p: Params): Promise<StepProc> {
    void signal, p;
    throw new Error('unimplemented: PiSpawner.spawn');
  }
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
export function startHarness<F extends Stdio>(
  cmd: HarnessCmd,
  p: Pick<Params, 'capsuleDir' | 'journal'>,
  attach: (child: ChildProcess) => F,
): Promise<Derivation<F>> {
  void cmd, p, attach;
  throw new Error('unimplemented: startHarness');
}

/**
 * Go: injectionFailed — tears down a harness whose initial prompt could not be written and answers the spawn error,
 * carrying the harness's stderr tail (a harness that died at startup never read the prompt; its stderr is the only
 * explanation, and the driver classifies the failure from it).
 */
export function injectionFailed(d: Derivation<Stdio>, err: unknown): Promise<Error> {
  void d, err;
  throw new Error('unimplemented: injectionFailed');
}

/**
 * Go: messageCommandID — the id (claude: the stream-json uuid) of the n-th owner message of dispatch spawnN:
 * `pf-msg-<spawnN>-<n>`, unique within the harness session (claude drops a message whose uuid its session holds).
 */
export function messageCommandID(spawnN: number, n: number): string {
  void spawnN, n;
  throw new Error('unimplemented: messageCommandID');
}

/**
 * Go: *proc as the spawn.Handle — one resident step process (pi RPC or claude stream-json) with its optional faces:
 * owner messages (Messenger), the turn state (TurnReporter) and the exit report (ExitReporter).
 */
export class StepProc implements Handle, Messenger, TurnReporter, ExitReporter {
  readonly derivation: Derivation<PiFrames | ClaudeFrames>;
  /** The dispatch's number within its session (every message id carries it). */
  readonly spawnN: number;

  constructor(derivation: Derivation<PiFrames | ClaudeFrames>, spawnN: number) {
    this.derivation = derivation;
    this.spawnN = spawnN;
  }

  /** Settles with the exit report once the process is gone (after onExit); never rejects. */
  get exited(): Promise<ExitInfo> {
    throw new Error('unimplemented: StepProc.exited');
  }

  pid(): number {
    throw new Error('unimplemented: StepProc.pid');
  }

  startedAt(): string {
    throw new Error('unimplemented: StepProc.startedAt');
  }

  /** Go: Alive — not done and the leader answers signal 0. */
  alive(): boolean {
    throw new Error('unimplemented: StepProc.alive');
  }

  done(): boolean {
    throw new Error('unimplemented: StepProc.done');
  }

  /** Go: ExitInfo — the frames' exit report once done, else code -1 and nothing else. */
  exitInfo(): ExitInfo {
    throw new Error('unimplemented: StepProc.exitInfo');
  }

  turnRunning(): boolean {
    throw new Error('unimplemented: StepProc.turnRunning');
  }

  /**
   * Go: SendMessage — refuses a gone process ("runtime: harness process <pid> is gone"), else steers
   * messageText(m) under messageCommandID(spawnN, n) through the frames (pi: a `prompt` with streamingBehavior
   * "steer"; claude: a stream-json user message awaited through command_lifecycle).
   */
  sendMessage(signal: AbortSignal, m: Message): Promise<Delivery> {
    void signal, m;
    throw new Error('unimplemented: StepProc.sendMessage');
  }

  /** Go: Terminate — Derivation.terminate. */
  terminate(boundMs: number): Promise<void> {
    void boundMs;
    throw new Error('unimplemented: StepProc.terminate');
  }
}
