import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';

export interface HostOpOwner {
  pid: number;
  pidStart: string;
  bootId: string;
}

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
  // comm can contain spaces, newlines and parentheses; only the final ')' delimits it.
  const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
  const start = fields[19];
  if (!start || !/^\d+$/.test(start)) throw new Error(`Cannot verify host operation PID ${pid}`);
  return fields[0] === 'Z' || fields[0] === 'X' ? undefined : start;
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

export function currentOwner(): HostOpOwner {
  const pid = process.pid;
  const pidStart = livePidStart(pid);
  if (pidStart === undefined) throw new Error('Cannot identify current host operation process');
  return { pid, pidStart, bootId: bootId() };
}

export function isHostOpOwnerAlive(owner: HostOpOwner): boolean {
  return owner.bootId === bootId() && owner.pidStart === livePidStart(owner.pid);
}

export function withHostOpLock<T>(path: string, turn: () => T): T {
  const fd = openSync(path, 'a', 0o600);
  try {
    // flock locks the inherited open-file description; this fd holds it after flock exits.
    // macOS has no flock(1); its perl takes the same BSD lock on the inherited descriptor.
    const [file, args] = darwin ? ['/usr/bin/perl', ['-MFcntl=:flock', '-e', 'open(my $h, ">>&=", 3) && flock($h, LOCK_EX) or exit 1']] :
      ['/usr/bin/flock', ['-x', '3']];
    const result = spawnSync(file, args, { stdio: ['ignore', 'ignore', 'pipe', fd] });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Cannot lock host operation state: ${result.stderr.toString().trim()}`);
    return turn();
  } finally {
    closeSync(fd);
  }
}
