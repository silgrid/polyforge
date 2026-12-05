// datalock.ts — the station's data-dir lock (Go daemon.go acquireDataDirLock + cellcfg/hostlock.go, M5): one engine
// per Host data dir, so one owner per work item — taken BEFORE the socket probe, because the probe alone races (two
// engines can both see a dead socket and both bind it). It is Go's own lock: an exclusive non-blocking flock on
// <data-dir>/daemon.lock (created 0600), the pid stamped inside, so a dev.28 Go `pf daemon` and a TS station exclude
// each other on one data dir in both directions (plan-test §3 G7; T1 G4).
//
// Node has no flock: util-linux flock(1) takes it (`flock -n <lock> …`, part of the base image) and a holder child
// keeps it for the station's lifetime, blocked reading a pipe from the station. The station exiting or a kill -9
// closes the pipe, the child exits and the kernel drops the lock — crash equals shutdown, nothing to take over.
// (polyforge#286 dev.29 E6)

import { spawn, type ChildProcess } from 'node:child_process';
import { open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Go cellcfg.HostLockFile: the lock file under the Host data dir. */
export const HostLockFile = 'daemon.lock';

/** flock(1)'s exit status when the lock is held (its -E): any value no command of the holder exits with. */
const heldExit = 75;

/** How long a refused start keeps retrying: a kill -9'd station's holder child exits within moments. */
const retryForMs = 1_000;

/** A held data-dir lock; release() ends its holder (idempotent). */
export interface DataDirLock {
  readonly path: string;
  release(): Promise<void>;
}

/** One attempt: the holder child holding the lock, 'held' when another process has it, or the failure. */
function tryHold(path: string, env: Readonly<Record<string, string | undefined>>): Promise<ChildProcess | 'held'> {
  return new Promise((resolve, reject) => {
    // the holder: once flock(1) holds the lock it runs `sh`, which says so and then blocks reading the station's
    // pipe; the pipe's end (the station exits, or is killed) ends it and the lock with it
    const child = spawn('flock', ['-n', '-E', String(heldExit), path, 'sh', '-c', 'echo held; exec cat >/dev/null'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: env['PATH'] ?? '/usr/bin:/bin' },
    });
    let out = '';
    let err = '';
    let settled = false;
    child.stdout!.on('data', (b: Buffer) => {
      out += b.toString();
      if (!settled && out.includes('held\n')) {
        settled = true;
        resolve(child);
      }
    });
    child.stderr!.on('data', (b: Buffer) => (err += b.toString()));
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      reject(new Error(`the data-dir lock ${path}: flock(1) did not start: ${e.message}`));
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      if (code === heldExit) resolve('held');
      else reject(new Error(`the data-dir lock ${path}: flock(1) exited ${code}: ${err.trim()}`));
    });
  });
}

/**
 * Takes the data-dir lock of dataDir (Go acquireDataDirLock), or rejects with Go's refusal naming the holder's pid
 * (`daemon: another daemon (pid N), or a running \`pf migrate cell-layout\`, holds the data-dir lock <path>`).
 */
export async function acquireDataDirLock(dataDir: string, env: Readonly<Record<string, string | undefined>>): Promise<DataDirLock> {
  const path = join(dataDir, HostLockFile);
  // Go HoldHostLock: O_CREATE|O_RDWR, 0600 (flock(1) would create it 0666 & umask)
  await (await open(path, 'a', 0o600)).close();
  let holder: ChildProcess | 'held' = 'held';
  for (const until = Date.now() + retryForMs; ; ) {
    holder = await tryHold(path, env);
    if (holder !== 'held' || Date.now() >= until) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (holder === 'held') {
    const pid = (await readFile(path, 'latin1').catch(() => '')).trim();
    throw new Error(`daemon: another daemon${pid !== '' ? ` (pid ${pid})` : ''}, or a running \`pf migrate cell-layout\`, holds the data-dir lock ${path}`);
  }
  const child = holder;
  // the pid stamp (diagnostics, Go's: a refused engine names the holder by it; the lock itself is the guard)
  await writeFile(path, `${process.pid}\n`);
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  let released: Promise<void> | null = null;
  return {
    path,
    release() {
      released ??= (async () => {
        child.stdin!.end();
        const t = setTimeout(() => child.kill('SIGKILL'), 5_000);
        await exited;
        clearTimeout(t);
      })();
      return released;
    },
  };
}
