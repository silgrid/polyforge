// This Mac's Kiri VM limits: the defaults (70 % of the Mac), the user's saved values, the environment the bundled Kiri
// engine starts with, and finding and stopping that engine. Kiri reads KIRI_CPUS and KIRI_MEMORY_MIB only when its
// daemon starts (`kiri engine start` spawns it with the caller's environment when none runs; `kiri engine restart`
// keeps the daemon), so applying new limits means stopping the daemon the bundled kiri started. A daemon some other
// Kiri started (the user's own Kiri.app) is never signalled. Loads without Electron, for the unit tests.
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { open, realpath, rm } from 'node:fs/promises';
import { availableParallelism, totalmem } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { LocalResourceLimits, LocalResources, LocalResourcesSaveResult } from '../shared/local-workstation-bridge.ts';
import { writePrivateAtomic } from './private-file.ts';

const execute = promisify(execFile);
const mebibyte = 1024 * 1024;
const memoryFloorMiB = 2048;
/** The user's limits under userData: `{"schema":1,"cpus":N,"memoryMiB":M}`, mode 0600; absent means the defaults. */
export const LOCAL_RESOURCES_FILE = 'local-resources.json';

/** This Mac: logical CPUs (what Kiri allows at most) and memory in MiB. */
export function thisMac(): LocalResourceLimits {
  return { cpus: availableParallelism(), memoryMiB: Math.floor(totalmem() / mebibyte) };
}

/** What setResources accepts, inclusive: CPUs 1 … the Mac's, memory 2048 MiB … 90 % of the Mac's (Kiri takes it as given). */
export function limitRange(machine: LocalResourceLimits): LocalResources['range'] {
  const memoryMax = Math.floor(machine.memoryMiB * 9 / 10);
  return { cpus: { min: 1, max: Math.max(1, machine.cpus) }, memoryMiB: { min: Math.min(memoryFloorMiB, memoryMax), max: memoryMax } };
}

function clamp(value: number, { min, max }: { min: number; max: number }) {
  return Math.min(max, Math.max(min, value));
}

/** 70 % of the Mac, rounded down in integer arithmetic (0.7 × 70 is 48.99… in floating point), within limitRange. */
export function defaultLimits(machine: LocalResourceLimits): LocalResourceLimits {
  const range = limitRange(machine);
  return {
    cpus: clamp(Math.floor(machine.cpus * 7 / 10), range.cpus),
    memoryMiB: clamp(Math.floor(machine.memoryMiB * 7 / 10), range.memoryMiB),
  };
}

/** The limits the engine should start with: the saved ones (brought into range, e.g. on a smaller Mac) or the defaults. */
export function wantedLimits(saved: LocalResourceLimits | null, machine: LocalResourceLimits): LocalResourceLimits {
  if (!saved) return defaultLimits(machine);
  const range = limitRange(machine);
  return { cpus: clamp(saved.cpus, range.cpus), memoryMiB: clamp(saved.memoryMiB, range.memoryMiB) };
}

/** Why `value` cannot be saved, in one sentence for the page; undefined when it can (null: back to the defaults). */
export function limitsIssue(value: unknown, machine: LocalResourceLimits): string | undefined {
  if (value === null) return undefined;
  const limits = value as Record<string, unknown>;
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(limits).sort().join() !== 'cpus,memoryMiB') {
    return '资源上限的格式不对。';
  }
  const range = limitRange(machine);
  const inRange = (key: 'cpus' | 'memoryMiB') => Number.isSafeInteger(limits[key]) &&
    (limits[key] as number) >= range[key].min && (limits[key] as number) <= range[key].max;
  if (!inRange('cpus')) return `CPU 上限需为 ${range.cpus.min}–${range.cpus.max} 之间的整数（核）。`;
  if (!inRange('memoryMiB')) return `内存上限需为 ${range.memoryMiB.min}–${range.memoryMiB.max} 之间的整数（MiB）。`;
  return undefined;
}

function savedShape(value: unknown): LocalResourceLimits | null {
  const record = value as Record<string, unknown>;
  if (typeof value !== 'object' || value === null || Object.keys(record).sort().join() !== 'cpus,memoryMiB,schema' ||
      record.schema !== 1) return null;
  const { cpus, memoryMiB } = record;
  if (!Number.isSafeInteger(cpus) || !Number.isSafeInteger(memoryMiB) || (cpus as number) < 1 || (memoryMiB as number) < 1) return null;
  return { cpus: cpus as number, memoryMiB: memoryMiB as number };
}

/**
 * The saved limits, or null for the defaults: also when the file is not a plain 0600 file of this user with one link,
 * or does not parse. The next save replaces it.
 */
export async function readSavedLimits(userData: string): Promise<LocalResourceLimits | null> {
  const file = await open(join(userData, LOCAL_RESOURCES_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => undefined);
  if (!file) return null;
  try {
    const st = await file.stat();
    if (!st.isFile() || (st.mode & 0o777) !== 0o600 || st.uid !== process.getuid?.() || st.nlink !== 1 || st.size > 4096) return null;
    return savedShape(JSON.parse(await file.readFile('utf8')));
  } catch { return null; }
  finally { await file.close(); }
}

/** Replaces the saved limits (a new 0600 file renamed into place, private-file.ts), or removes them for null. */
export async function saveLimits(userData: string, limits: LocalResourceLimits | null): Promise<void> {
  const path = join(userData, LOCAL_RESOURCES_FILE);
  if (!limits) {
    await rm(path, { force: true });
    return;
  }
  await writePrivateAtomic(fsPromises, path,
    Buffer.from(`${JSON.stringify({ schema: 1, cpus: limits.cpus, memoryMiB: limits.memoryMiB })}\n`, 'utf8'));
}

/** Checks and saves the page's value; nothing restarts. */
export async function saveResources(userData: string, value: unknown): Promise<LocalResourcesSaveResult> {
  const issue = limitsIssue(value, thisMac());
  if (issue) return { ok: false, message: issue };
  try {
    await saveLimits(userData, value as LocalResourceLimits | null);
    return { ok: true };
  } catch { return { ok: false, message: '无法保存资源上限。' }; }
}

/** The environment that sets the limits for the Kiri daemon that `kiri engine start` spawns. */
export function kiriEnv(limits: LocalResourceLimits): { KIRI_CPUS: string; KIRI_MEMORY_MIB: string } {
  return { KIRI_CPUS: String(limits.cpus), KIRI_MEMORY_MIB: String(limits.memoryMiB) };
}

/**
 * Whether the VM runs with `wanted`, from what Kiri reports: CPUs exactly; memory as the guest's MemTotal, which sits
 * a few percent under the ceiling (kernel reservations; Apple's balloon counts as used, MemTotal stays), so it matches
 * from 6 % (at least 256 MiB) under the ceiling up to the ceiling. Undefined when it cannot tell: no report, or no
 * MemTotal (0 while the VM sleeps).
 */
export function limitsApplied(effective: LocalResourceLimits | undefined, wanted: LocalResourceLimits): boolean | undefined {
  if (!effective) return undefined;
  if (effective.cpus !== wanted.cpus) return false;
  if (effective.memoryMiB <= 0) return undefined;
  const slack = Math.max(256, Math.floor(wanted.memoryMiB * 6 / 100));
  return effective.memoryMiB <= wanted.memoryMiB && effective.memoryMiB >= wanted.memoryMiB - slack;
}

/** Kiri daemons by who started them: `bundled` runs one of `engines` (absolute paths) as `<engine> daemon`. */
export type KiriDaemons = { bundled: number[]; other: number[] };

/**
 * Reads `ps -o pid= -o args=` output. Only an exact executable path counts as bundled (paths may hold spaces, e.g.
 * …/Application Support/…); any other `…/kiri daemon` is someone else's Kiri.
 */
export function kiriDaemons(listing: string, engines: string[]): KiriDaemons {
  const daemons: KiriDaemons = { bundled: [], other: [] };
  for (const line of listing.split('\n')) {
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const [, pid, args] = match;
    if (engines.some(engine => args === `${engine} daemon` || args.startsWith(`${engine} daemon `))) daemons.bundled.push(Number(pid));
    else if (/(?:^|\/)kiri daemon(?: |$)/.test(args)) daemons.other.push(Number(pid));
  }
  return daemons;
}

/** The running Kiri daemons; `engine` is the bundled kiri executable (userData/kiri-runtime/…/MacOS/kiri). */
export async function listDaemons(engine: string): Promise<KiriDaemons> {
  const engines = [...new Set([engine, await realpath(engine).catch(() => engine)])];
  const { stdout } = await execute('/bin/ps', ['-A', '-ww', '-o', 'pid=', '-o', 'args='], { timeout: 10_000, maxBuffer: 16 * mebibyte });
  return kiriDaemons(stdout, engines);
}

/** Which Kiri started the running engine: someone else's wins over a bundled one, as the safe answer. */
export function engineOwner(daemons: KiriDaemons): LocalResources['engine'] {
  return daemons.other.length ? 'other' : daemons.bundled.length ? 'bundled' : 'none';
}

type StopOptions = {
  list?: () => Promise<KiriDaemons>;
  signal?: (pid: number, name: NodeJS.Signals) => void;
  timeoutMs?: number;
  intervalMs?: number;
};

/**
 * Stops the bundled daemons `pids` as Kiri's own updater does: SIGTERM (Kiri stops its containers and the VM and
 * removes its socket), then SIGKILL after `timeoutMs`. Each signal goes only to a PID a fresh listing still shows as
 * the bundled daemon. Rejects when one survives SIGKILL or `abort` fires.
 */
export async function stopDaemons(engine: string, pids: number[], abort: AbortSignal, options: StopOptions = {}): Promise<void> {
  const { list = () => listDaemons(engine), timeoutMs = 30_000, intervalMs = 250 } = options;
  const send = options.signal ?? ((pid, name) => {
    try { process.kill(pid, name); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  });
  const alive = async () => (await list()).bundled.filter(pid => pids.includes(pid));
  const waitGone = async (ms: number) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const left = await alive();
      if (!left.length || Date.now() >= deadline) return left;
      await delay(intervalMs, undefined, { signal: abort });
    }
  };
  for (const pid of await alive()) send(pid, 'SIGTERM');
  const stuck = await waitGone(timeoutMs);
  if (!stuck.length) return;
  for (const pid of stuck) send(pid, 'SIGKILL');
  if ((await waitGone(5_000)).length) throw new Error('The bundled Kiri engine did not stop.');
}

/** What the page shows; `effective` only with both numbers (MemTotal is 0 while the VM sleeps). */
export function describeResources({ machine, saved, effective, daemons }: { machine: LocalResourceLimits;
  saved: LocalResourceLimits | null; effective?: LocalResourceLimits; daemons: KiriDaemons }): LocalResources {
  const known = effective && effective.cpus > 0 && effective.memoryMiB > 0 ? effective : undefined;
  return {
    machine, defaults: defaultLimits(machine), saved, range: limitRange(machine),
    ...(known && { effective: known }),
    engine: engineOwner(daemons),
    applied: limitsApplied(known, wantedLimits(saved, machine)) === true,
  };
}
