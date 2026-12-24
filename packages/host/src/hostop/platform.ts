// The host-op process identity and state lock, as the runtime that owns the state directory uses them (moved here from
// apps/hostop/state/platform.ts): the owner a state record names, and the flock that serializes every claim and patch.
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { parseProcStat } from '@polyforge/kernel';
import type { HostOpOwner } from './wire.ts';

export type { HostOpOwner };

const darwin = process.platform === 'darwin';
const darwinRead = (file: string, args: string[]) =>
  execFileSync(file, args, { encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'ignore'] });

function bootId(): string {
  // Lowercased so both platforms share the client's boot-id format.
  const id = darwin ? darwinRead('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']).trim().toLowerCase() :
    readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!id) throw new Error('Missing host boot identity');
  return id;
}

function livePidStart(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid host operation PID');
  if (darwin) return darwinPidStart(pid);
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    // A hidden /proc entry is not evidence that a process is dead.
    try {
      process.kill(pid, 0);
    } catch (probe) {
      if ((probe as NodeJS.ErrnoException).code === 'ESRCH') return undefined;
      throw probe;
    }
    throw new Error(`Cannot verify host operation PID ${pid}`);
  }
  const fields = parseProcStat(stat);
  if (!fields) throw new Error(`Cannot verify host operation PID ${pid}`);
  return fields.state === 'Z' || fields.state === 'X' ? undefined : fields.start;
}

function darwinPidStart(pid: number): string | undefined {
  let row: string;
  try { row = darwinRead('/bin/ps', ['-o', 'stat=', '-o', 'lstart=', '-p', String(pid)]).trim(); }
  catch (err) { if ((err as { status?: number }).status === 1) return undefined; throw err; }
  const [, state, start] = /^(\S+)\s+(.+)$/.exec(row) ?? [];
  const seconds = Date.parse(`${start} UTC`) / 1000;
  if (!Number.isSafeInteger(seconds)) throw new Error(`Cannot verify host operation PID ${pid}`);
  return state.startsWith('Z') ? undefined : String(seconds);
}

/** The owner identity of any live pid; undefined when its start time cannot be read. */
export function processOwner(pid: number): HostOpOwner | undefined {
  let pidStart: string | undefined;
  try { pidStart = livePidStart(pid); } catch { return undefined; }
  if (pidStart === undefined) return undefined;
  return { pid, pidStart, bootId: bootId() };
}

export function currentOwner(): HostOpOwner {
  const owner = processOwner(process.pid);
  if (owner === undefined) throw new Error('Cannot identify current host operation process');
  return owner;
}

export function isHostOpOwnerAlive(owner: HostOpOwner): boolean {
  return owner.bootId === bootId() && owner.pidStart === livePidStart(owner.pid);
}

/** The exit status of a `lockCommand` that does not wait, when another process holds the lock. */
export const lockHeldExit = 75;

/**
 * The command that takes an exclusive flock on the descriptor it inherits as 3, which keeps the lock until it is closed;
 * macOS has no flock(1), its perl does. `wait` false: a held lock is not waited for (`lockHeldExit`).
 */
export function lockCommand(mac = darwin, wait = true): [file: string, args: string[]] {
  if (!mac) return ['/usr/bin/flock', [...wait ? [] : ['-n', '-E', String(lockHeldExit)], '-x', '3']];
  // Two statements: a `my` variable is not visible until the statement that declares it has ended.
  const take = wait ? 'flock($h, LOCK_EX) or die "$!\\n"' :
    `flock($h, LOCK_EX | LOCK_NB) or do { exit ${lockHeldExit} if $!{EWOULDBLOCK}; die "$!\\n" }`;
  return ['/usr/bin/perl', ['-Mstrict', '-MErrno', '-MFcntl=:flock', '-e', `open(my $h, ">>&=", 3) or die "$!\\n"; ${take}`]];
}

export function withHostOpLock<T>(path: string, turn: () => T): T {
  const fd = openSync(path, 'a', 0o600);
  try {
    // The lock belongs to the inherited open-file description; this fd holds it after the command exits.
    const [file, args] = lockCommand();
    const result = spawnSync(file, args, { stdio: ['ignore', 'ignore', 'pipe', fd] });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Cannot lock host operation state: ${result.stderr.toString().trim()}`);
    return turn();
  } finally {
    closeSync(fd);
  }
}
