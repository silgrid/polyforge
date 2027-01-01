import { spawn } from 'node:child_process';
import type { ChildProcess, StdioOptions } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { processStart } from '../proc/index.ts';

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function stopGroup(pgid: number, start: string | undefined, killMs = 2000): Promise<void> {
  if (!Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid || !start) return;
  const currentStart = processStart(pgid);
  if (currentStart !== undefined && currentStart !== start) return;
  if (!groupAlive(pgid)) return;
  try { process.kill(-pgid, 'SIGTERM'); } catch {}
  const softDeadline = Date.now() + killMs;
  while (groupAlive(pgid) && Date.now() < softDeadline) await sleep(50);
  if (!groupAlive(pgid)) return;
  try { process.kill(-pgid, 'SIGKILL'); } catch {}
  const hardDeadline = Date.now() + 5000;
  while (groupAlive(pgid) && Date.now() < hardDeadline) await sleep(50);
  if (groupAlive(pgid)) throw new Error(`process group ${pgid} refused to die`);
}

export function signalGroup(child: ChildProcess, signal: NodeJS.Signals, open = child.exitCode === null && child.signalCode === null): void {
  if (!child.pid || !open) return;
  try { process.kill(-child.pid, signal); }
  catch {
    try { child.kill(signal); } catch {}
  }
}

/** Signals go until close, not only the child's exit: what it left in the group may still hold the output open. */
export function groupStopper(child: ChildProcess, killMs = 2000): () => void {
  let closed = false;
  let killTimer: NodeJS.Timeout | undefined;
  let releaseTimer: NodeJS.Timeout | undefined;
  child.once('close', () => {
    closed = true;
    if (killTimer) killGroup(child);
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

export type GroupEnd = { code: number | null; signal?: string | null; error?: Error };

export interface GroupedRun {
  child: ChildProcess;
  readonly timedOut: boolean;
  stop: () => void;
  ended: Promise<GroupEnd>;
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
}

export function spawnGrouped(file: string, args: readonly string[], opts: {
  cwd?: string;
  env?: NodeJS.ProcessEnv | Record<string, string>;
  stdio: StdioOptions;
  timeoutMs?: number;
  killMs?: number;
  reap?: boolean;
}): GroupedRun {
  const child = spawn(file, [...args], { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, detached: true, stdio: opts.stdio });
  let timedOut = false;
  const stop = opts.killMs === undefined ? () => killGroup(child) : groupStopper(child, opts.killMs);
  const timer = opts.timeoutMs === undefined ? undefined : setTimeout(() => { timedOut = true; stop(); }, opts.timeoutMs);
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
