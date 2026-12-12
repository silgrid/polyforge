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

import { constants } from 'node:os';
import type { Readable, Writable } from 'node:stream';
import { LineReader, MaxLineBytes } from './lines.ts';

/** ExitInfo describes how a derived process ended. */
export interface ExitInfo {
  /** the exit status (-1 when the process was killed by a signal) */
  code: number;
  /** names the terminating signal, "" when it exited normally */
  signal: string;
  /** the tail of the process's stderr (bounded), as it stands when the ExitInfo is read */
  stderrTail: string;
  /**
   * When the ExitInfo was read, the copy of the process's stderr had not yet caught up with what the process left
   * in its pipe (its drain bound passed first), so stderrTail may lack the process's last words.
   */
  stderrIncomplete: boolean;
  /**
   * When the ExitInfo was read, the stdout reader had not yet caught up with what the process left in its pipe
   * (its drain bound passed first), so the process's last records may not have reached onRecord yet.
   */
  stdoutIncomplete: boolean;
}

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
  /** Called after an overlong stdout line was dropped (V fails its session on one). */
  onOverlong?: (() => void) | null;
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

// Go's syscall signal table on Linux (zerrors_linux_amd64.go): number → String().
const goSignals = [
  '', 'hangup', 'interrupt', 'quit', 'illegal instruction', 'trace/breakpoint trap', 'aborted', 'bus error',
  'floating point exception', 'killed', 'user defined signal 1', 'segmentation fault', 'user defined signal 2',
  'broken pipe', 'alarm clock', 'terminated', 'stack fault', 'child exited', 'continued', 'stopped (signal)', 'stopped',
  'stopped (tty input)', 'stopped (tty output)', 'urgent I/O condition', 'CPU time limit exceeded',
  'file size limit exceeded', 'virtual timer expired', 'profiling timer expired', 'window changed', 'I/O possible',
  'power failure', 'bad system call',
];

/**
 * Go's syscall.Signal(n).String() on Linux for a node signal name ("SIGKILL" → "killed"); "" for null, "signal N"
 * for a number without a name in Go's table.
 */
export function goSignalName(signal: NodeJS.Signals | string | null): string {
  if (signal === null || signal === '') return '';
  const n = (constants.signals as Record<string, number | undefined>)[signal] ?? (/^\d+$/.test(signal) ? Number(signal) : undefined);
  if (n === undefined) return signal;
  return goSignals[n] || `signal ${n}`;
}

// Go's unicode.IsSpace set (strings.TrimSpace; unlike String.prototype.trim it keeps U+FEFF).
const goSpace = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const goTrim = new RegExp(`^[${goSpace}]+|[${goSpace}]+$`, 'g');
const goBlank = new RegExp(`^[${goSpace}]*$`);

/** The poll interval of a catch-up. */
const quietMs = 20;

/** One pipe's catch-up state (Go pipeReader): chunks seen, and whether a read after the reap found the pipe empty. */
interface Pipe {
  seq: number;
  caught: boolean;
  wake: (() => void) | null;
}

function newPipe(present: boolean): Pipe {
  return { seq: 0, caught: !present, wake: null };
}

function markCaught(p: Pipe): void {
  p.caught = true;
  const wake = p.wake;
  p.wake = null;
  wake?.();
}

/**
 * Waits for p to catch up, from the reap: resolves true once it did, false once boundMs passed first. A pipe that
 * has not caught up by then is still watched, so a later exitInfo() sees a late catch-up (Go: the reader keeps going).
 *
 * Go declares the catch-up at the first read after the reap that finds the pipe empty. Node reads a pipe in the
 * event loop's poll phase whenever it is readable, so the equivalent is a poll phase after the reap that delivered
 * nothing: each probe waits quietMs (a timer), then compares in the check phase (setImmediate), which runs right
 * after the poll phase of the same loop turn — never before it, however late a busy loop runs the timer.
 */
function catchUp(p: Pipe, boundMs: number): Promise<boolean> {
  if (p.caught) return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const bound = setTimeout(() => {
      if (settled) return;
      settled = true;
      timer?.unref();
      resolve(false);
    }, boundMs);
    p.wake = () => {
      clearTimeout(timer);
      clearTimeout(bound);
      if (!settled) {
        settled = true;
        resolve(true);
      }
    };
    const probe = () => {
      const before = p.seq;
      timer = setTimeout(() => setImmediate(() => {
        if (p.caught) return;
        if (p.seq === before) markCaught(p);
        else probe();
      }), quietMs);
      if (settled) timer.unref();
    };
    probe();
  });
}

function asBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  const u = chunk as Uint8Array;
  return Buffer.from(u.buffer, u.byteOffset, u.byteLength);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The log a frame writes to when StdioOptions.log is not given: one line on stderr. */
export const stderrLog = (text: string): void => void process.stderr.write(text + '\n');

/** Attaches the harness-neutral frames to proc; every complete non-blank stdout line goes to onLine. */
export function attachStdio(proc: HarnessProcess, onLine: (line: string) => void, o: StdioOptions = {}): Stdio {
  const log = o.log ?? stderrLog;
  const maxLine = o.maxLineBytes ?? MaxLineBytes;
  const keepHead = o.stderrKeep === 'head';
  const stderrMax = o.stderrBytes ?? StderrTailBytes;
  const mirror = o.stderrMirror ?? null;
  const pid = proc.pid ?? 0;

  // stdin: the command channel
  const stdin = proc.stdin;
  let closed = stdin === null;
  let broken: Error | null = null;
  stdin?.on('error', err => {
    broken ??= err;
  });

  function writeLine(text: string): Promise<void> {
    if (closed || stdin === null) return Promise.reject(new Error('runtime: agent stdio closed'));
    if (broken !== null || stdin.destroyed || !stdin.writable) {
      return Promise.reject(new Error(`runtime: agent not accepting commands: ${errorText(broken ?? 'stdin is not writable')}`));
    }
    return new Promise((resolve, reject) => {
      stdin.write(text + '\n', err => (err ? reject(new Error(`runtime: agent not accepting commands: ${errorText(err)}`)) : resolve()));
    });
  }

  function closeInput(): void {
    if (closed) return;
    closed = true;
    stdin?.end();
  }

  // stdout: bounded lines, in order
  const out = newPipe(proc.stdout !== null);
  const lines = new LineReader(maxLine);
  const deliver = (line: string) => {
    if (goBlank.test(line)) return;
    try {
      onLine(line);
    } catch (err) {
      log(`harness: a stdout record's consumer failed: ${errorText(err)}`);
    }
  };
  const overlong = (before: number) => {
    for (let n = before; n < lines.overlong; n++) {
      log(`runtime: stdout line over ${maxLine} bytes dropped: runtime: stdout line exceeded the bounded reader limit`);
      try {
        o.onOverlong?.();
      } catch (err) {
        log(`harness: the overlong-line consumer failed: ${errorText(err)}`);
      }
    }
  };
  if (proc.stdout !== null) {
    const stdout = proc.stdout;
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      const before = lines.overlong;
      const rest = lines.end();
      if (rest !== null) deliver(rest);
      overlong(before);
      markCaught(out);
    };
    stdout.on('data', (chunk: unknown) => {
      out.seq++;
      const before = lines.overlong;
      for (const line of lines.push(asBuffer(chunk))) deliver(line);
      overlong(before);
    });
    stdout.on('end', end);
    stdout.on('close', end);
    stdout.on('error', err => {
      log(`runtime: harness stdout read failed: ${errorText(err)}`);
      end();
    });
  }

  // stderr: a bounded copy, mirrored on request
  const errPipe = newPipe(proc.stderr !== null);
  let kept = Buffer.alloc(0);
  if (proc.stderr !== null) {
    const stderr = proc.stderr;
    stderr.on('data', (chunk: unknown) => {
      errPipe.seq++;
      const b = asBuffer(chunk);
      if (keepHead) {
        if (kept.length < stderrMax) kept = Buffer.concat([kept, b.subarray(0, stderrMax - kept.length)]);
      } else {
        kept = Buffer.concat([kept, b]);
        if (kept.length > stderrMax) kept = Buffer.from(kept.subarray(kept.length - stderrMax));
      }
      mirror?.write(b);
    });
    const end = () => markCaught(errPipe);
    stderr.on('end', end);
    stderr.on('close', end);
    stderr.on('error', err => {
      log(`runtime: harness stderr read failed: ${errorText(err)}`);
      end();
    });
  }

  // exit: the reap, both catch-ups, then the report
  let reaped = false;
  let done = false;
  let code: number | null = null;
  let signal: NodeJS.Signals | null = null;
  const { promise: exited, resolve: resolveExited } = Promise.withResolvers<ExitInfo>();

  function info(): ExitInfo {
    if (!done) return { code: -1, signal: '', stderrTail: '', stderrIncomplete: false, stdoutIncomplete: false };
    return report();
  }

  // The exit as it stands now: the stderr bytes kept and both catch-ups re-read (Go exitInfo).
  function report(): ExitInfo {
    return {
      code: code ?? -1,
      signal: goSignalName(signal),
      stderrTail: kept.toString('utf8').replace(goTrim, ''),
      stderrIncomplete: !errPipe.caught,
      stdoutIncomplete: !out.caught,
    };
  }

  function reap(c: number | null, s: NodeJS.Signals | null): void {
    if (reaped) return;
    reaped = true;
    code = c;
    signal = s;
    const status = c !== null ? `exit status ${c}` : `signal: ${goSignalName(s)}`;
    const outBound = o.stdoutDrainMs ?? StdoutDrainMs;
    const errBound = o.stderrDrainMs ?? StderrDrainMs;
    void Promise.all([catchUp(out, outBound), catchUp(errPipe, errBound)]).then(([outOK, errOK]) => {
      if (!outOK) {
        log(`runtime: harness ${pid} exited (${status}) but its stdout reader had not caught up ${outBound}ms later: the exit's last stdout records may be missing`);
      }
      if (!errOK) {
        log(`runtime: harness ${pid} exited (${status}) but its stderr copy had not caught up ${errBound}ms later: the exit's stderr tail may be incomplete`);
      }
      const announced = report();
      try {
        o.onExit?.(announced);
      } catch (err) {
        log(`harness: the exit consumer failed: ${errorText(err)}`);
      }
      done = true;
      resolveExited(announced);
    });
  }

  if (proc.exitCode !== null || proc.signalCode !== null) reap(proc.exitCode, proc.signalCode);
  proc.once('exit', (c, s) => reap(c, s));
  proc.once('error', err => {
    // A spawn that failed (no pid) never emits 'exit'; any other error (a failed kill) is not an exit.
    if (proc.pid !== undefined) return;
    log(`runtime: harness start failed: ${errorText(err)}`);
    closed = true;
    reap(null, null);
  });

  return {
    pid: () => pid,
    writeLine,
    closeInput,
    inputClosed: () => closed || broken !== null,
    exited,
    done: () => done,
    exitInfo: info,
  };
}

/** attachStdio for a harness whose stdout lines decode to records: each record (decode's null = none) goes to onRecord with its line. */
export function attachRecords<R>(proc: HarnessProcess, decode: (line: string) => R | null, onRecord: (record: R, line: string) => void, o: StdioOptions = {}): Stdio {
  return attachStdio(proc, (line) => {
    const record = decode(line);
    if (record !== null) onRecord(record, line);
  }, o);
}
