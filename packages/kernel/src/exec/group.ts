// The one way a child that must not be left behind is started: in its own process group (spawned detached), so the
// whole group can be ended at once — by its deadline, a cancel or an output limit. The hub's capability checks, the
// doctor's bounded runs and the host's long installs and checks all start their children here.
//
// Node built-ins only, so every package (hub included) can import it.

import { spawn } from 'node:child_process';
import type { ChildProcess, StdioOptions } from 'node:child_process';

/**
 * Signals the child's process group (its own: spawned detached), else the child alone, while `open`: by default while
 * the child runs. Nothing after (its pid may be reused); a group outlives its leader only while a member is alive,
 * which keeps the id.
 */
export function signalGroup(child: ChildProcess, signal: NodeJS.Signals, open = child.exitCode === null && child.signalCode === null): void {
  if (!child.pid || !open) return;
  try { process.kill(-child.pid, signal); }
  catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

/**
 * A stop for the process group of `child` (spawned detached): SIGTERM, SIGKILL `killMs` later, and a second after
 * that its stdout and stderr are closed. Signals go until close, not only the child's exit: what it left running in
 * the group may still hold the output open. Calling it again repeats SIGTERM and keeps the first deadline.
 */
export function groupStopper(child: ChildProcess, killMs = 2000): () => void {
  let closed = false;
  let killTimer: NodeJS.Timeout | undefined;
  let releaseTimer: NodeJS.Timeout | undefined;
  child.once('close', () => {
    closed = true;
    clearTimeout(killTimer);
    clearTimeout(releaseTimer);
  });
  return () => {
    signalGroup(child, 'SIGTERM', !closed);
    killTimer ??= setTimeout(() => {
      signalGroup(child, 'SIGKILL', !closed);
      // A process that left the group (setsid) is out of reach and may hold the pipes for as long as it lives.
      releaseTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 1000).unref();
    }, killMs).unref();
  };
}

/** The end of a grouped child: its exit status and ending signal, or its start error. */
export type GroupEnd = { code: number | null; signal?: string | null; error?: Error };

/** One run of a child in its own process group. */
export interface GroupedRun {
  child: ChildProcess;
  /** The run's deadline passed: the group was signalled. */
  readonly timedOut: boolean;
  /** Ends the whole group now — an output limit, a cancel — as the deadline does. */
  stop: () => void;
  /** The child's end; never rejects. */
  ended: Promise<GroupEnd>;
}

/** Kills the child's process group whole, ignoring one already gone. */
function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group already ended */ }
}

/**
 * Runs `file` in its own process group (spawned detached, `stdio` the caller's) until it ends: the deadline — and
 * `stop` — ends the whole group, SIGKILL at once, or `killMs` giving SIGTERM first and SIGKILL that much later.
 * `reap` kills the group a last time at the end, so a member that outlived the leader does not outlive the run.
 */
export function spawnGrouped(file: string, args: readonly string[], opts: {
  cwd?: string;
  env?: NodeJS.ProcessEnv | Record<string, string>;
  stdio: StdioOptions;
  timeoutMs: number;
  killMs?: number;
  reap?: boolean;
}): GroupedRun {
  const child = spawn(file, [...args], { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, detached: true, stdio: opts.stdio });
  let timedOut = false;
  const stop = opts.killMs === undefined ? () => killGroup(child) : groupStopper(child, opts.killMs);
  const timer = setTimeout(() => { timedOut = true; stop(); }, opts.timeoutMs);
  const ended = new Promise<GroupEnd>(resolve => {
    child.once('error', error => resolve({ code: null, error }));
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (opts.reap) killGroup(child);
      resolve({ code, signal });
    });
  });
  return { child, get timedOut() { return timedOut; }, stop, ended };
}
