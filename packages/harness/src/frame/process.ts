// process.ts — Go: internal/polyforge/runtime/spawn.go proc (stdout reader, stderr tail, stdin channel, exit
// catch-up and ExitInfo); V: apps/workstation/service/adapters/{pi,claude}.ts process wiring (polyforge#286 dev.29
// HX2, F12b).
//
// The frame layer sits on the stdio of a process the caller already spawned: the caller owns the binary path (so a
// test injects fakepi), argv, environment, cwd, setsid and the teardown; the frames own reading, writing and the
// exit report. attachStdio is the harness-neutral core under attachPi, attachClaude and attachOnce:
//
//   - stdout: bounded lines (LineReader) handed to onLine in order; a blank line is not handed on;
//   - stderr: a bounded copy (the last bytes for a resident step harness, the first for a one-shot task), mirrored
//     to a writer when the caller asks (Go mirrors a step's stderr to the station's);
//   - stdin: one line per write, in order; closeInput ends it (pi reads EOF as its orderly shutdown request, claude
//     exits on it once idle), and every later write fails;
//   - exit: once the process is reaped, the stdout reader and the stderr copy each get their own bound to catch up
//     with what the dead process left in its pipe (a descendant merely holding a pipe open costs nothing), then
//     onExit runs, done() turns true and exited settles.

import type { Readable, Writable } from 'node:stream';
import type { ExitInfo } from '@polyforge/pf-engine/spawn';

/** Go stdoutDrainBound: how long the exit report waits, after the reap, for the stdout reader to catch up. */
export const StdoutDrainMs = 5000;
/** Go stderrDrainBound: the stderr copy's own catch-up bound. */
export const StderrDrainMs = 5000;
/** Go stderrTailBytes: the bytes of a resident harness's stderr kept (its last ones). */
export const StderrTailBytes = 4096;

/**
 * The spawned process the frames read and write: a node:child_process ChildProcess spawned with stdio pipes
 * satisfies it. Attach right after the spawn (before the event loop turns), so no exit is missed.
 */
export interface HarnessProcess {
  readonly pid?: number | undefined;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', listener: (err: Error) => void): unknown;
}

/** Options of every attach (all optional). */
export interface StdioOptions {
  /** The longest stdout line kept, in bytes (MaxLineBytes); a longer one is dropped and logged. */
  maxLineBytes?: number;
  /** The stderr bytes kept (StderrTailBytes; attachOnce: TaskStderrBytes). */
  stderrBytes?: number;
  /** Which stderr bytes are kept: the last ones ('tail', a resident harness) or the first ('head', attachOnce). */
  stderrKeep?: 'tail' | 'head';
  /** A writer every stderr chunk is mirrored to (null = none). */
  stderrMirror?: Writable | null;
  /** The stdout catch-up bound after the reap (StdoutDrainMs). */
  stdoutDrainMs?: number;
  /** The stderr catch-up bound after the reap (StderrDrainMs). */
  stderrDrainMs?: number;
  /**
   * Called exactly once when the process is gone — after the stdout reader (every line through the sink) and the
   * stderr copy each caught up or passed its bound — before done() turns true and exited settles (spawn.Params
   * onExit).
   */
  onExit?: ((info: ExitInfo) => void) | null;
  /** Diagnostics (an overlong line, a refused fire-and-forget command, a sink that threw); default: process.stderr. */
  log?: (text: string) => void;
}

/** The harness-neutral face of an attached process. */
export interface Stdio {
  /** The process id (0 when the spawn failed). */
  pid(): number;
  /**
   * Writes text and a newline on stdin; settles once the bytes are handed to the pipe. Rejects with
   * "runtime: agent stdio closed" after closeInput, "runtime: agent not accepting commands: <cause>" when the pipe
   * refuses them.
   */
  writeLine(text: string): Promise<void>;
  /** Ends stdin (idempotent): written lines still reach the process, then EOF. */
  closeInput(): void;
  /** Whether closeInput ran (or stdin failed). */
  inputClosed(): boolean;
  /** Settles with the exit report once the process is gone (see StdioOptions.onExit); never rejects. */
  readonly exited: Promise<ExitInfo>;
  /** Whether the exit was reported. */
  done(): boolean;
  /**
   * The exit as it stands now (spawn.ExitReporter): the stderr bytes kept and both catch-ups re-read at each call;
   * before the exit, code -1 and nothing else.
   */
  exitInfo(): ExitInfo;
}

/**
 * Go's syscall.Signal(n).String() on Linux for a node signal name ("SIGKILL" → "killed"); "" for null, "signal N"
 * for a number without a name in Go's table.
 */
export function goSignalName(signal: NodeJS.Signals | string | null): string {
  void signal;
  throw new Error('unimplemented: goSignalName');
}

/** Attaches the harness-neutral frames to proc; every complete non-blank stdout line goes to onLine. */
export function attachStdio(proc: HarnessProcess, onLine: (line: string) => void, o: StdioOptions = {}): Stdio {
  void proc;
  void onLine;
  void o;
  throw new Error('unimplemented: attachStdio');
}
