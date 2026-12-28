import type { Writable } from 'node:stream';
import { LineSplitter, groupAlive, sameProcess, spawnGroupLeader } from '../common.ts';

// The child gets pipes of its own: a shared stream turns non-blocking under its Node, and a mid-line exit would glue the report on.
// The guard never reads the stdin the child inherits: closing it is Pi's orderly shutdown.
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
  reason: 'stopped' | 'host-exit' | 'line-limit' | null;
  error?: string;
}

export interface GuardedChild {
  pid: number;
  start: number | null;
  ready: Promise<void>;
  done: Promise<GuardExit>;
  stdin: Writable;
  stop(): Promise<void>;
}

export interface GuardOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  onLine(line: string): void;
  onStderr?(chunk: string): void;
  graceMs?: number;
}

export const GUARD_GRACE_MS = 5_000;
export const GUARD_LINE_LIMIT = 32 * 1024 * 1024;
const POLL_MS = 50;
const sleep = (ms: number) => new Promise<void>(done => { setTimeout(done, ms); });

export function spawnGuarded(options: GuardOptions): GuardedChild {
  const graceMs = options.graceMs ?? GUARD_GRACE_MS;
  const { child: guard, pid, start, ready, markReady: resolveReady } = spawnGroupLeader(GUARD_SOURCE,
    [String(process.pid), String(graceMs), options.command, ...options.args], { ...options, stdin: 'pipe' },
    'Could not start the subagent process.');
  const stdin = guard.stdin!;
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
        } catch {}
      }
      options.onLine(line);
    };
    guard.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      for (const line of lines.next(chunk)) handle(line);
      if (!lines.tooLong || overflow) return;
      overflow = true;
      lines.rest();
      void stop();
    });
    guard.stderr.setEncoding('utf8').on('data', (chunk: string) => options.onStderr?.(chunk));
    const finish = (fallback: GuardExit) => {
      if (exited) return;
      exited = true;
      stdin.destroy();
      if (!result && groupAlive(pid)) {
        try { process.kill(-pid, 'SIGKILL'); } catch {}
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
    if (start !== null ? sameProcess(pid, start) : true) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
    }
    const deadline = Date.now() + graceMs + 1_000;
    while (!exited && Date.now() < deadline) await sleep(POLL_MS);
    if (groupAlive(pid)) {
      try { process.kill(-pid, 'SIGKILL'); } catch {}
    }
  };
  return { pid, start, ready, done, stdin, stop };
}
