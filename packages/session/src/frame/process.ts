// Frames on the stdio of a process the caller already spawned; the caller owns the binary path (a test injects fakepi),
// argv, environment, cwd, setsid and the teardown.
//
// closeInput ends stdin: pi reads EOF as its orderly shutdown request, claude exits on it once idle. After the reap the
// stdout reader and the stderr copy each get their own bound to catch up with what the dead process left in its pipe; a
// descendant merely holding a pipe open costs nothing.

import type { Readable, Writable } from 'node:stream';
import { LineReader, MaxLineBytes } from './lines.ts';

export interface ExitInfo {
  /** -1: killed by a signal */
  code: number;
  /** "": exited normally */
  signal: string;
  /** the kept part of stderr (StdioOptions.stderrKeep) */
  stderrTail: string;
}

/** How long the exit report waits, after the reap, for the stdout reader to catch up. */
export const StdoutDrainMs = 5000;
/** The same for the stderr copy. */
export const StderrDrainMs = 5000;
/** Of a resident harness's stderr the last bytes are kept. */
export const StderrTailBytes = 4096;

/**
 * A ChildProcess spawned with stdio pipes satisfies it. Attach right after the spawn, before the event loop turns, or
 * the exit can be missed.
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

export interface StdioOptions {
  /** Default MaxLineBytes; a longer line is dropped and logged. */
  maxLineBytes?: number;
  /** Default StderrTailBytes. */
  stderrBytes?: number;
  /** The last bytes (a resident harness) or the first (attachOnce). */
  stderrKeep?: 'tail' | 'head';
  stdoutDrainMs?: number;
  stderrDrainMs?: number;
  /** Called exactly once, after stdout and stderr caught up or passed their bounds, before done() turns true and exited settles. */
  onExit?: ((info: ExitInfo) => void) | null;
  /** Diagnostics; default: process.stderr. */
  log?: (text: string) => void;
  onOverlong?: (() => void) | null;
}

export interface Stdio {
  /** 0 when the spawn failed. */
  pid(): number;
  /** Settles once the bytes are handed to the pipe; rejects after closeInput or when the pipe refuses them. */
  writeLine(text: string): Promise<void>;
  /** Idempotent; written lines still reach the process, then EOF. */
  closeInput(): void;
  /** Also true once stdin failed. */
  inputClosed(): boolean;
  /** Never rejects. */
  readonly exited: Promise<ExitInfo>;
  done(): boolean;
  /** Before the exit: code -1 and nothing else. */
  exitInfo(): ExitInfo;
}

// Go's unicode.IsSpace set (strings.TrimSpace; unlike String.prototype.trim it keeps U+FEFF).
const goSpace = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const goTrim = new RegExp(`^[${goSpace}]+|[${goSpace}]+$`, 'g');
const goBlank = new RegExp(`^[${goSpace}]*$`);

const quietMs = 20;

/** `caught`: a read after the reap found the pipe empty. */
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
 * Resolves true once p caught up from the reap, false when boundMs passed first. Node reads a readable pipe in the event
 * loop's poll phase, so caught up means a poll phase after the reap that delivered nothing: each probe waits quietMs (a
 * timer), then compares in the check phase (setImmediate), which runs right after the poll phase of the same loop turn,
 * however late a busy loop runs the timer.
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

export const stderrLog = (text: string): void => void process.stderr.write(text + '\n');

export function attachStdio(proc: HarnessProcess, onLine: (line: string) => void, o: StdioOptions = {}): Stdio {
  const log = o.log ?? stderrLog;
  const maxLine = o.maxLineBytes ?? MaxLineBytes;
  const keepHead = o.stderrKeep === 'head';
  const stderrMax = o.stderrBytes ?? StderrTailBytes;
  const pid = proc.pid ?? 0;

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
    });
    const end = () => markCaught(errPipe);
    stderr.on('end', end);
    stderr.on('close', end);
    stderr.on('error', err => {
      log(`runtime: harness stderr read failed: ${errorText(err)}`);
      end();
    });
  }

  let reaped = false;
  let done = false;
  let code: number | null = null;
  let signal: NodeJS.Signals | null = null;
  const { promise: exited, resolve: resolveExited } = Promise.withResolvers<ExitInfo>();

  function info(): ExitInfo {
    if (!done) return { code: -1, signal: '', stderrTail: '' };
    return report();
  }

  function report(): ExitInfo {
    return {
      code: code ?? -1,
      signal: signal ?? '',
      stderrTail: kept.toString('utf8').replace(goTrim, ''),
    };
  }

  function reap(c: number | null, s: NodeJS.Signals | null): void {
    if (reaped) return;
    reaped = true;
    code = c;
    signal = s;
    const status = c !== null ? `exit status ${c}` : `signal: ${s ?? ''}`;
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

/** A line for which decode answers null is dropped. */
export function attachRecords<R>(proc: HarnessProcess, decode: (line: string) => R | null, onRecord: (record: R, line: string) => void, o: StdioOptions = {}): Stdio {
  return attachStdio(proc, (line) => {
    const record = decode(line);
    if (record !== null) onRecord(record, line);
  }, o);
}
