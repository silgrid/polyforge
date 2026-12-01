import { spawn } from 'node:child_process';
import { groupAlive, nodeExecutable, procStartTime, sameProcess } from '../common.ts';

/**
 * Process layer of the background tasks. Ported from pi-web
 * `lib/bg-supervisor.ts` (MIT, see ../SOURCE.md); the wrapper source is
 * unchanged. Changes: the wrapper runs under {@link nodeExecutable} (Pi's own
 * Node), its start time is recorded next to its pid, and a stop signals the
 * wrapper by pid only while that pid still has the recorded start time.
 *
 * Every task runs in its own process group behind a small wrapper process:
 * `node -e <wrapper source>` is spawned with `detached: true`, so the wrapper
 * becomes the process group leader; the wrapper starts `/bin/sh -c <command>`
 * inside its group, streams the child's output to the task log under a byte
 * cap, watches the host pid it was told (the Pi process; capturing
 * `process.ppid` at its own start is too late: the host may die before the
 * wrapper finishes booting), and kills the whole group when that host is gone.
 */

/** The per-task log cap (64 MiB). */
export const BG_LOG_MAX_BYTES_DEFAULT = 64 * 1024 * 1024;

export interface BgSupervisorSpawnOptions {
  /** The command line, run as `/bin/sh -c <command>`. */
  command: string;
  /** The session's cwd, the task's working directory. */
  cwd: string;
  /** The task's environment (already sanitized by the caller). */
  env: NodeJS.ProcessEnv;
  /** Absolute path of the task log; its parent directory must exist. */
  logPath: string;
  /** Byte cap of the task log; defaults to {@link BG_LOG_MAX_BYTES_DEFAULT}. */
  logMaxBytes?: number;
  /** The pid of the host whose death must take the group with it; defaults to the current process (Pi). */
  hostPid?: number;
}

export interface BgSupervisorResult {
  /** The shell's exit code, when it exited on its own. */
  exitCode: number | null;
  /** The signal name that ended the shell, when a signal did. */
  signal: string | null;
  /** How many bytes the log holds at the end, when the wrapper could count them. */
  bytesWritten: number | null;
  /** `log-limit` when the byte cap stopped the group, `stopped` when a SIGTERM to the wrapper did. */
  reason: 'log-limit' | 'stopped' | null;
}

export interface BgSupervisorTask {
  /** The wrapper's pid, which is the task's process group id. */
  pgid: number;
  /** The wrapper's start time, null where /proc is unavailable. */
  start: number | null;
  logPath: string;
  /** Resolves once the wrapper has installed its signal handlers (it prints `R` first). */
  ready: Promise<void>;
  /** Resolves once the task's process group is gone (with the wrapper's report when it could write one). */
  done: Promise<BgSupervisorResult>;
  /** Stops the task's whole process group; idempotent (a gone group is a success). */
  stop(): Promise<void>;
}

/**
 * The wrapper process. It runs as its own group leader and, in order:
 *  - prints `R` to stdout (fd 1, synchronous) as soon as its SIGTERM handler is
 *    installed — a stop that lands earlier would hit node's default SIGTERM
 *    disposition and lose the `stopped` report;
 *  - spawns `/bin/sh -c <command>` (argv: command, cwd, logPath, logMaxBytes, hostPid);
 *  - streams the child's stdout and stderr to the log, counting bytes and never
 *    writing past the byte cap (a chunk is cut to the remaining room);
 *  - stops the whole group past the cap, reporting `log-limit`;
 *  - answers a SIGTERM addressed to itself (a stop's first step, from the
 *    extension or from the host) by reporting `stopped` and killing the group;
 *  - polls its parent pid against the host pid it was told and kills the group
 *    as soon as they differ (the Pi process died);
 *  - prints one JSON result line to stdout before dying.
 */
const WRAPPER_SOURCE = String.raw`
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const command = process.argv[1];
const cwd = process.argv[2];
const logPath = process.argv[3];
const maxBytesArg = Number(process.argv[4]);
const maxBytes = Number.isFinite(maxBytesArg) && maxBytesArg > 0 ? maxBytesArg : 64 * 1024 * 1024;
const hostPid = Number(process.argv[5]);
const logFd = fs.openSync(logPath, "a");
let bytes = 0;
let settled = false;
function writeResult(result) {
  if (settled) return;
  settled = true;
  try { fs.writeSync(1, JSON.stringify(result) + "\n"); } catch {}
}
function killGroup() {
  try { process.kill(-process.pid, "SIGKILL"); } catch {}
}
process.on("SIGTERM", () => {
  writeResult({ exitCode: null, signal: "SIGTERM", bytesWritten: bytes, reason: "stopped" });
  killGroup();
  process.exit(0);
});
try { fs.writeSync(1, "R\n"); } catch {}
const child = spawn("/bin/sh", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"] });
function append(chunk) {
  const room = maxBytes - bytes;
  if (room <= 0) return;
  const write = room < chunk.length ? chunk.subarray(0, room) : chunk;
  bytes += write.length;
  try { fs.writeSync(logFd, write); } catch {}
  if (bytes >= maxBytes) {
    writeResult({ exitCode: null, signal: null, bytesWritten: bytes, reason: "log-limit" });
    killGroup();
    process.exit(0);
  }
}
child.stdout.on("data", append);
child.stderr.on("data", append);
child.on("exit", (code, signal) => {
  // The child's stdio may still hold the command's last bytes when the shell
  // exits, and a straggler may still be writing through the inherited pipe:
  // drain both pipes (bounded — a straggler that never ends cannot hold the
  // task) before reporting, so the log keeps the whole output.
  let pendingPipes = 2;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    // Report first: the group kill below includes this wrapper.
    writeResult({ exitCode: code, signal: signal == null ? null : String(signal), bytesWritten: bytes, reason: null });
    killGroup();
    process.exit(0);
  };
  const settle = () => {
    pendingPipes -= 1;
    if (pendingPipes <= 0) finish();
  };
  const drain = (stream) => {
    // The end event may already have fired before this handler registered.
    if (stream.readableEnded) settle();
    else stream.once("end", settle);
  };
  drain(child.stdout);
  drain(child.stderr);
  // Ref'd: the report must land even when nothing else holds the loop.
  setTimeout(finish, 2000);
});
child.on("error", (error) => {
  writeResult({ exitCode: null, signal: null, bytesWritten: bytes, reason: null, error: String((error && error.message) || error) });
  process.exit(0);
});
const hostWatch = setInterval(() => {
  if (!Number.isFinite(hostPid) || process.ppid !== hostPid) {
    killGroup();
    process.exit(0);
  }
}, 250);
hostWatch.unref();
`;

const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms); });

const READY_TIMEOUT_MS = 10_000;
const STOP_TERM_GRACE_MS = 2_000;
const STOP_POLL_MS = 50;

/** Spawns the task behind its wrapper process; throws synchronously when the spawn itself fails. */
export function spawnBgSupervisedTask(options: BgSupervisorSpawnOptions): BgSupervisorTask {
  const logMaxBytes = options.logMaxBytes ?? BG_LOG_MAX_BYTES_DEFAULT;
  const hostPid = options.hostPid ?? process.pid;
  const child = spawn(
    nodeExecutable(),
    ['-e', WRAPPER_SOURCE, '--', options.command, options.cwd, options.logPath, String(logMaxBytes), String(hostPid)],
    { detached: true, cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const pgid = child.pid;
  if (!pgid) {
    child.on('error', () => {}); // the spawn error is reported by the throw below
    throw new Error(`could not spawn the background task wrapper (cwd: ${options.cwd})`);
  }
  // The start time is fixed at fork, so reading it now names the wrapper even after it execs.
  const start = procStartTime(pgid);
  let resultSettled = false;
  let readySettled = false;
  let stdoutBuffer = '';
  let resolveReadyRef: () => void = () => {};
  const resolveReady = (): void => {
    if (readySettled) return;
    readySettled = true;
    resolveReadyRef();
  };
  const ready = new Promise<void>(resolve => {
    resolveReadyRef = resolve;
    // A wrapper that never reports in (crashed, host gone) must not block a stop.
    const timer = setTimeout(resolve, READY_TIMEOUT_MS);
    timer.unref?.();
  });
  const done = new Promise<BgSupervisorResult>(resolve => {
    const settle = (result: BgSupervisorResult): void => {
      if (resultSettled) return;
      resultSettled = true;
      resolve(result);
      resolveReady();
    };
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      for (;;) {
        const lineEnd = stdoutBuffer.indexOf('\n');
        if (lineEnd === -1) return;
        const line = stdoutBuffer.slice(0, lineEnd);
        stdoutBuffer = stdoutBuffer.slice(lineEnd + 1);
        if (line === 'R') {
          resolveReady();
          continue;
        }
        try {
          const parsed = JSON.parse(line) as Partial<BgSupervisorResult>;
          settle({
            exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : null,
            signal: typeof parsed.signal === 'string' ? parsed.signal : null,
            bytesWritten: typeof parsed.bytesWritten === 'number' ? parsed.bytesWritten : null,
            reason: parsed.reason === 'log-limit' || parsed.reason === 'stopped' ? parsed.reason : null,
          });
        } catch {
          // A malformed line falls through to the close event below.
        }
      }
    });
    // Drained, never surfaced: the task's own output lives in its log.
    child.stderr.on('data', () => {});
    child.on('close', (code, signal) => {
      // A wrapper that reported nothing and died of SIGTERM was stopped while still booting.
      settle({ exitCode: code, signal: signal ?? null, bytesWritten: null, reason: signal === 'SIGTERM' ? 'stopped' : null });
    });
    child.on('error', () => {
      settle({ exitCode: null, signal: null, bytesWritten: null, reason: null });
    });
  });
  const stop = async (): Promise<void> => {
    await ready;
    // SIGTERM to the wrapper first, so it reports `stopped` itself — but only while
    // its pid still names the process this task started. A wrapper already gone
    // leaves at most its group behind, and a group id is never handed to a new
    // process while the group still has members.
    if (start !== null ? sameProcess(pgid, start) : !resultSettled) {
      try { process.kill(pgid, 'SIGTERM'); } catch { /* fall through to the group */ }
    } else if (groupAlive(pgid)) {
      try { process.kill(-pgid, 'SIGTERM'); } catch { /* fall through to the poll */ }
    }
    const deadline = Date.now() + STOP_TERM_GRACE_MS;
    while (groupAlive(pgid) && Date.now() < deadline) {
      await sleep(STOP_POLL_MS);
    }
    if (!groupAlive(pgid)) return;
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      return;
    }
    const killDeadline = Date.now() + 500;
    while (groupAlive(pgid) && Date.now() < killDeadline) {
      await sleep(STOP_POLL_MS);
    }
  };
  return { pgid, start, logPath: options.logPath, ready, done, stop };
}
