import type { Writable } from 'node:stream';
import { LineSplitter, groupAlive, sameProcess, spawnGroupLeader } from '../common.ts';

/**
 * The guard process that runs one child Pi. Same shape as the background-task
 * wrapper (../bg-tasks/supervisor.ts): `node -e <guard source>` is spawned
 * detached, so the guard leads its own process group, and it watches the host
 * pid (the parent Pi) so a child never outlives the session that started it.
 *
 * The child's stdout and stderr are pipes the guard owns; the guard relays
 * them to its own stdout and stderr, so it is the only writer of the stream
 * the extension reads. (Sharing that stream with the child was unsafe: the
 * child's Node makes the shared descriptor non-blocking, and a child that
 * exits mid-line left the guard's report glued to its unfinished last line —
 * the report was lost and the run read as SIGKILLed.) The guard adds two lines
 * of its own, each on a line of its own: `{"type":"polyforge_guard","event":
 * "ready"}` before the child starts and `{"type":"polyforge_guard","event":
 * "exit",…}` once the child ended and its pipes are drained (bounded: a
 * straggler holding them cannot hold the report), then kills what is left of
 * the group.
 *
 * The child's stdin is the guard's own (inherited): the extension writes the
 * child's RPC commands into the pipe it holds to the guard's stdin, and the
 * guard never reads it. Closing that pipe is the child's orderly shutdown (Pi's
 * RPC mode exits on stdin EOF); when the guard dies first the extension closes
 * it, so the child is never left waiting for commands.
 *
 * A SIGTERM to the guard (from the extension or from the host) or the host's
 * death sends SIGTERM to the child — Pi then kills its own tool processes and
 * exits — and SIGKILLs the whole group after a grace period.
 *
 * A stdout line longer than {@link GUARD_LINE_LIMIT} is never read whole: the
 * extension stops reading, stops the child the same way, and the run ends with
 * reason `line-limit`.
 */
const GUARD_SOURCE = String.raw`
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const hostPid = Number(process.argv[1]);
const graceArg = Number(process.argv[2]);
const graceMs = Number.isFinite(graceArg) && graceArg > 0 ? graceArg : 5000;
const command = process.argv[3];
const args = process.argv.slice(4);
const pause = new Int32Array(new SharedArrayBuffer(4));
let child = null;
let stopping = null;
let finished = false;
let broken = false;
let lineOpen = false;
// Writes all of buffer to fd, waiting out a full non-blocking descriptor; false once the reader is gone.
function writeAll(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    try {
      offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
    } catch (error) {
      if (error && error.code === "EAGAIN") { Atomics.wait(pause, 0, 0, 5); continue; }
      return false;
    }
  }
  return true;
}
function out(chunk) {
  if (broken || chunk.length === 0) return;
  if (!writeAll(1, chunk)) { broken = true; return; }
  lineOpen = chunk[chunk.length - 1] !== 10;
}
function line(value) {
  // Always a line of its own, whatever the child left unfinished.
  out(Buffer.from((lineOpen ? "\n" : "") + JSON.stringify(Object.assign({ type: "polyforge_guard" }, value)) + "\n"));
}
function finish(result) {
  if (finished) return;
  finished = true;
  line(Object.assign({ event: "exit" }, result));
  // The report is written (synchronously); the group kill below includes this guard.
  try { process.kill(-process.pid, "SIGKILL"); } catch {}
  process.exit(0);
}
function terminate(reason) {
  if (stopping) return;
  stopping = reason;
  try { if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); } catch {}
  // Ref'd: the group goes even when the child ignores SIGTERM.
  setTimeout(() => finish({ code: null, signal: "SIGKILL", reason: stopping }), graceMs);
}
process.on("SIGTERM", () => terminate("stopped"));
line({ event: "ready", pid: process.pid });
child = spawn(command, args, { stdio: ["inherit", "pipe", "pipe"] });
child.stdout.on("data", out);
child.stderr.on("data", (chunk) => { writeAll(2, chunk); });
child.on("error", (error) => {
  finish({ code: null, signal: null, reason: stopping, error: String((error && error.message) || error) });
});
child.on("exit", (code, signal) => {
  const result = { code, signal: signal == null ? null : String(signal), reason: stopping };
  let pending = 2;
  const settle = () => { pending -= 1; if (pending <= 0) finish(result); };
  for (const stream of [child.stdout, child.stderr]) {
    if (stream.closed) settle();
    else stream.once("close", settle);
  }
  setTimeout(() => finish(result), 2000);
});
const hostWatch = setInterval(() => {
  if (!Number.isFinite(hostPid) || process.ppid !== hostPid) terminate("host-exit");
}, 250);
hostWatch.unref();
`;

export interface GuardExit {
  code: number | null;
  signal: string | null;
  /**
   * `stopped` when a SIGTERM to the guard ended the child, `host-exit` when the parent Pi died, `line-limit` when
   * the child wrote a stdout line over {@link GUARD_LINE_LIMIT} and was stopped for it.
   */
  reason: 'stopped' | 'host-exit' | 'line-limit' | null;
  error?: string;
}

export interface GuardedChild {
  /** The guard's pid, which is also the process group id. */
  pid: number;
  /** The guard's start time, null where /proc is unavailable. */
  start: number | null;
  ready: Promise<void>;
  done: Promise<GuardExit>;
  /** The child's stdin (through the guard's): one RPC command per line; `end()` asks the child to exit. */
  stdin: Writable;
  /** Stops the child (SIGTERM, then SIGKILL to the group); idempotent. */
  stop(): Promise<void>;
}

export interface GuardOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Receives every stdout line that is not the guard's own. */
  onLine(line: string): void;
  /** Receives the child's stderr. */
  onStderr?(chunk: string): void;
  graceMs?: number;
}

export const GUARD_GRACE_MS = 5_000;
/** The longest stdout line read from the child, in characters: the host's limit for one Pi RPC record. */
export const GUARD_LINE_LIMIT = 32 * 1024 * 1024;
const POLL_MS = 50;
const sleep = (ms: number) => new Promise<void>(done => { setTimeout(done, ms); });

export function spawnGuarded(options: GuardOptions): GuardedChild {
  const graceMs = options.graceMs ?? GUARD_GRACE_MS;
  const { child: guard, pid, start, ready, markReady: resolveReady } = spawnGroupLeader(GUARD_SOURCE,
    [String(process.pid), String(graceMs), options.command, ...options.args], { ...options, stdin: 'pipe' },
    'Could not start the subagent process.');
  const stdin = guard.stdin!;
  // A child that is gone (or a guard that died) makes writes fail with EPIPE: the run's end reports it.
  stdin.on('error', () => {});
  let exited = false;
  const done = new Promise<GuardExit>(resolve => {
    const lines = new LineSplitter(GUARD_LINE_LIMIT);
    let overflow = false;
    let result: GuardExit | undefined;
    const handle = (line: string) => {
      if (!line.trim()) return;
      if (line.startsWith('{"type":"polyforge_guard"')) {
        try {
          const value = JSON.parse(line) as Record<string, unknown>;
          if (value.event === 'ready') {
            resolveReady();
            return;
          }
          if (value.event === 'exit') {
            result = {
              code: typeof value.code === 'number' ? value.code : null,
              signal: typeof value.signal === 'string' ? value.signal : null,
              reason: value.reason === 'stopped' || value.reason === 'host-exit' ? value.reason : null,
              ...(typeof value.error === 'string' ? { error: value.error } : {}),
            };
            return;
          }
        } catch {
          // Not the guard's line after all: hand it on.
        }
      }
      options.onLine(line);
    };
    guard.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      for (const line of lines.next(chunk)) handle(line);
      if (!lines.tooLong || overflow) return;
      // The rest of the stream, the guard's report included, goes unread.
      overflow = true;
      lines.rest();
      void stop();
    });
    guard.stderr.setEncoding('utf8').on('data', (chunk: string) => options.onStderr?.(chunk));
    const finish = (fallback: GuardExit) => {
      if (exited) return;
      exited = true;
      // Without a guard nobody waits for the child: its stdin closes, and whatever is left of the group goes.
      stdin.destroy();
      if (!result && groupAlive(pid)) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
      }
      const rest = lines.rest();
      if (rest) handle(rest);
      resolveReady();
      resolve(overflow ? { ...fallback, reason: 'line-limit' } : result ?? fallback);
    };
    guard.on('close', (code, signal) => finish({ code, signal: signal ?? null, reason: null }));
    guard.on('error', error => finish({ code: null, signal: null, reason: null, error: error.message }));
  });
  const stop = async () => {
    await ready;
    if (exited) return;
    // The guard by pid only while its pid still names the process started here.
    if (start !== null ? sameProcess(pid, start) : true) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
    }
    const deadline = Date.now() + graceMs + 1_000;
    while (!exited && Date.now() < deadline) await sleep(POLL_MS);
    if (groupAlive(pid)) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
    }
  };
  return { pid, start, ready, done, stdin, stop };
}
