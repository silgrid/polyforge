// procrig.ts — copied for the runtime-recover tests from test/runtime-proc/helpers.ts (D1b's process-test helpers:
// owned process trees, run markers, liveness polls), so this lane's tests depend on no other lane's test files.
// polyforge#286 dev.29 D1e.

// Shared fixtures of the process-layer tests (polyforge#286 dev.29 D1b). Every process a test starts is tracked and
// killed at the test's end: its own process group while node has not reaped it (each is started detached, its own
// session) and every process carrying the test's unique markers — never anything else.
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { formatRFC3339NanoUTC } from '@polyforge/pf-core/gostd';
import { procStat } from '../../../session/src/runtime/proc/index.ts';
import { scanEnvMarker } from '../../../session/src/runtime/proc/index.ts';

/** A marker value unique to this test run (the L4 scan reads the whole host's /proc). */
export function runMarker(base: string): string {
  return `${base}-${process.pid}-${randomBytes(4).toString('hex')}`;
}

/** time.Now().UTC().Format(time.RFC3339Nano) at millisecond precision. */
export function nowStamp(): string {
  return formatRFC3339NanoUTC(BigInt(Date.now()) * 1_000_000n);
}

/** The processes one test owns, and its teardown. */
export class Owned {
  #children: ChildProcess[] = [];
  #markers: [string, string][] = [];
  #dirs: string[] = [];

  /** Starts cmd in its own session (setsid, `detached: true`), stdio ignored. */
  start(cmd: string, args: string[], opts: SpawnOptions = {}): ChildProcess {
    const c = spawn(cmd, args, { stdio: 'ignore', detached: true, ...opts });
    c.on('error', () => {});
    this.#children.push(c);
    if (!c.pid) throw new Error(`spawn ${cmd} failed`);
    return c;
  }

  /** Tracks a marker pair: every live process carrying both is killed at teardown. */
  marker(wi: string, daemonID = ''): void {
    this.#markers.push([wi, daemonID]);
  }

  async tempDir(prefix: string): Promise<string> {
    const d = await mkdtemp(join(tmpdir(), `d1b-${prefix}-`));
    this.#dirs.push(d);
    return d;
  }

  async teardown(): Promise<void> {
    for (const c of this.#children) {
      // a child node has already reaped may have handed its pid (and group number) on: only a child not yet
      // reaped is signaled by number; its orphans carry the test's markers
      if (c.exitCode !== null || c.signalCode !== null) continue;
      for (const target of [-c.pid!, c.pid!]) {
        try {
          process.kill(target, 'SIGKILL');
        } catch { /* gone */ }
      }
    }
    for (const [wi, d] of this.#markers) {
      for (const id of await scanEnvMarker(wi, d)) {
        try {
          process.kill(id.pid, 'SIGKILL');
        } catch { /* gone */ }
      }
    }
    for (const d of this.#dirs) await rm(d, { recursive: true, force: true });
  }
}

/** Runs body with an Owned whose processes never outlive the test. */
export async function owning(body: (o: Owned) => Promise<void>): Promise<void> {
  const o = new Owned();
  try {
    await body(o);
  } finally {
    await o.teardown();
  }
}

/** The environment of a marked test process. */
export function marked(wi: string, daemonID = '', extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, PF_WI_ID: wi, PF_DAEMON_ID: daemonID, ...extra };
}

/** Live (non-zombie) members of process group pgid. */
export async function groupMembers(pgid: number): Promise<number[]> {
  const out: number[] = [];
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const st = await procStat(Number(name));
    if (st && st.state !== 'Z' && st.pgrp === pgid) out.push(Number(name));
  }
  return out;
}

/** Whether pid is a live, non-zombie process. */
export async function alive(pid: number): Promise<boolean> {
  const st = await procStat(pid);
  return st !== null && st.state !== 'Z';
}

/** Polls until cond holds or boundMs passes; answers whether it held. */
export async function until(cond: () => Promise<boolean>, boundMs = 5_000): Promise<boolean> {
  const end = Date.now() + boundMs;
  for (;;) {
    if (await cond()) return true;
    if (Date.now() > end) return false;
    await sleep(20);
  }
}

/**
 * `sh -c "sleep 300 & exec sleep 300"` as its own session leader: a parent with one grandchild in the same group
 * (cleanup_test.go startTree). startedAt is the wall clock just before the fork, as Go's test stamps it.
 */
export async function startTree(o: Owned, wi: string, daemonID = ''): Promise<{ pid: number; startedAt: string }> {
  const startedAt = nowStamp();
  const c = o.start('sh', ['-c', 'sleep 300 & exec sleep 300'], wi === '' ? {} : { env: marked(wi, daemonID) });
  const pid = c.pid!;
  if (!await until(async () => (await groupMembers(pid)).length >= 2)) {
    throw new Error(`tree never grew a grandchild (members=${(await groupMembers(pid)).length})`);
  }
  return { pid, startedAt };
}

/** Reads a pid a fixture wrote to file, waiting for it. */
export async function readPid(file: string, boundMs = 10_000): Promise<number> {
  let pid = 0;
  const ok = await until(async () => {
    pid = Number((await readFile(file, 'utf8').catch(() => '')).trim());
    return pid > 1;
  }, boundMs);
  if (!ok) throw new Error(`no pid in ${file}`);
  return pid;
}
