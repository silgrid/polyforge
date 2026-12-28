import { groupAlive, sameProcess, spawnGroupLeader } from '../common.ts';
import { BG_LOG_MAX_BYTES } from './protocol.ts';

/** The wrapper is told the host's pid: reading process.ppid at its own start is too late, as the host may have died. */

export interface BgSupervisorSpawnOptions {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  logPath: string;
  logMaxBytes?: number;
}

export interface BgSupervisorResult {
  exitCode: number | null;
  signal: string | null;
  bytesWritten: number | null;
  reason: 'log-limit' | 'stopped' | null;
}

export interface BgSupervisorTask {
  pgid: number;
  start: number | null;
  logPath: string;
  ready: Promise<void>;
  done: Promise<BgSupervisorResult>;
  stop(): Promise<void>;
}

/** It prints `R` once its SIGTERM handler is installed: a stop that lands earlier loses the `stopped` report. */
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

const STOP_TERM_GRACE_MS = 2_000;
const STOP_POLL_MS = 50;

export function spawnBgSupervisedTask(options: BgSupervisorSpawnOptions): BgSupervisorTask {
  const logMaxBytes = options.logMaxBytes ?? BG_LOG_MAX_BYTES;
  const { child, pid: pgid, start, ready, markReady: resolveReady } = spawnGroupLeader(WRAPPER_SOURCE,
    [options.command, options.cwd, options.logPath, String(logMaxBytes), String(process.pid)], options,
    `could not spawn the background task wrapper (cwd: ${options.cwd})`);
  let resultSettled = false;
  let stdoutBuffer = '';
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
        } catch {}
      }
    });
    child.stderr.on('data', () => {});
    child.on('close', (code, signal) => {
      settle({ exitCode: code, signal: signal ?? null, bytesWritten: null, reason: signal === 'SIGTERM' ? 'stopped' : null });
    });
    child.on('error', () => {
      settle({ exitCode: null, signal: null, bytesWritten: null, reason: null });
    });
  });
  const stop = async (): Promise<void> => {
    await ready;
    if (start !== null ? sameProcess(pgid, start) : !resultSettled) {
      try { process.kill(pgid, 'SIGTERM'); } catch {}
    } else if (groupAlive(pgid)) {
      try { process.kill(-pgid, 'SIGTERM'); } catch {}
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
