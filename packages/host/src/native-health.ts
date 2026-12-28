import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { readHostConfig, readSupervisor } from './hostop/layout.ts';
import { isHostOpOwnerAlive, type HostOpOwner } from './hostop/platform.ts';
import { tailscaleCliPath, tailscaleHealth, tailscaleSocket, type TailscaleHealth } from './tailscale-node.ts';

export type UnitHealth = { active: 'active' | 'inactive' | 'failed' | 'transitioning' | 'unknown'; enabled: boolean | null };
export type NativeServices = {
  supervisor: UnitHealth;
  aihub: UnitHealth;
  station: UnitHealth;
  hold: boolean | null;
  unfinished: boolean | null;
};

type Result = { stdout: string; code?: number } | { missing: true } | undefined;
type Command = (file: string, args: string[], signal: AbortSignal) => Promise<Result>;

const command: Command = (file, args, signal) => new Promise(resolve => {
  execFile(file, args, { signal, cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, timeout: 4000,
    killSignal: 'SIGKILL', maxBuffer: 128 * 1024 }, (error, stdout) => {
    resolve(!error ? { stdout } : error.code === 'ENOENT' ? { missing: true }
      : typeof error.code === 'number' ? { stdout, code: error.code } : undefined);
  });
});

const unknownUnit: UnitHealth = { active: 'unknown', enabled: null };
const inactiveUnit: UnitHealth = { active: 'inactive', enabled: null };

function alive(owner: HostOpOwner): boolean {
  try { return isHostOpOwnerAlive(owner); } catch { return false; }
}

const ownerUnit = (owner: HostOpOwner | undefined): UnitHealth =>
  owner === undefined ? unknownUnit : { active: alive(owner) ? 'active' : 'inactive', enabled: null };

// Existence is enough: a broken or stuck operation still blocks readiness, and its contents stay private.
async function marker(state: string, name: 'hold' | 'host-op.json'): Promise<boolean | null> {
  try { await lstat(join(state, 'host', name)); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : null; }
}

export async function nativeLinuxHealth(state: string, _port: number, _installRoot: string, _signal: AbortSignal, _run?: Command): Promise<{
  services: NativeServices;
}> {
  const record = readSupervisor(join(state, 'host'));
  const service = (name: 'aihub' | 'station'): UnitHealth => {
    if (!record) return unknownUnit;
    const entry = record.services[name];
    if (!entry) return inactiveUnit;
    return ownerUnit({ pid: entry.pid, pidStart: entry.pidStart, bootId: record.bootId });
  };
  const [hold, unfinished] = await Promise.all([marker(state, 'hold'), marker(state, 'host-op.json')]);
  return { services: { supervisor: ownerUnit(record), aihub: service('aihub'), station: service('station'), hold, unfinished } };
}

export type NativeLinuxHealthOptions = { port: number; installRoot: string; command?: Command };

/** The page port comes from host.json. */
export type NativeTailscaleOptions = { state: string; installRoot: string; command?: Command };

/**
 * Its own socket separates it from any system Tailscale. With the switch off (host.json `tailscaleEnabled === false`)
 * there is no row at all.
 */
export async function nativeTailscaleHealth(options: NativeTailscaleOptions, signal: AbortSignal): Promise<TailscaleHealth | undefined> {
  const run = options.command ?? command;
  const host = readHostConfig(join(options.state, 'host'));
  if (host?.tailscaleEnabled === false) return undefined;
  const port = typeof host?.port === 'number' && Number.isInteger(host.port) ? host.port : 30143;
  const cli = async (args: readonly string[], _timeoutMs?: number) => {
    const result = await run(tailscaleCliPath(options.installRoot), ['--socket', tailscaleSocket(options.state), ...args], signal);
    if (!result || !('stdout' in result)) return { code: -1, stdout: '', stderr: 'no answer' };
    if ('missing' in result) return { code: -1, stdout: '', stderr: 'missing' };
    return { code: result.code ?? 0, stdout: result.stdout, stderr: '' };
  };
  return tailscaleHealth(cli, { port });
}
