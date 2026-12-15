import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tailscaleCliPath, tailscaleHealth, tailscaleSocket, type TailscaleHealth } from './tailscale-node.ts';

export type UnitHealth = { active: 'active' | 'inactive' | 'failed' | 'transitioning' | 'unknown'; enabled: boolean | null };
export type NativeServices = { aihub: UnitHealth; station: UnitHealth; hold: boolean | null; unfinished: boolean | null };

type Result = { stdout: string; code?: number } | { missing: true } | undefined;
type Command = (file: string, args: string[], signal: AbortSignal) => Promise<Result>;

const command: Command = (file, args, signal) => new Promise(resolve => {
  execFile(file, args, { signal, cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, timeout: 4000,
    killSignal: 'SIGKILL', maxBuffer: 128 * 1024 }, (error, stdout) => {
    resolve(!error ? { stdout } : error.code === 'ENOENT' ? { missing: true }
      : typeof error.code === 'number' ? { stdout, code: error.code } : undefined);
  });
});

const unitProperties = ['ActiveState', 'UnitFileState'];
const unknownUnit: UnitHealth = { active: 'unknown', enabled: null };

function readUnit(result: Result): UnitHealth {
  if (!result || !('stdout' in result)) return unknownUnit;
  const fields = new Map(result.stdout.trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  const state = fields.get('ActiveState');
  const active = state === 'active' || state === 'inactive' || state === 'failed' ? state
    : state === 'activating' || state === 'deactivating' || state === 'reloading' || state === 'refreshing' ? 'transitioning' : 'unknown';
  const unitFile = fields.get('UnitFileState');
  return { active, enabled: unitFile === undefined ? null : unitFile === 'enabled' };
}

// Existence is enough: a broken or stuck operation still blocks readiness, and its contents stay private.
async function marker(state: string, name: 'hold' | 'host-op.json'): Promise<boolean | null> {
  try { await lstat(join(state, 'host', name)); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : null; }
}

export async function nativeLinuxHealth(state: string, port: number, installRoot: string, signal: AbortSignal, run = command): Promise<{
  services: NativeServices;
}> {
  const unit = async (name: 'polyforge-aihub.service' | 'polyforge-station.service') =>
    readUnit(await run('/usr/bin/systemctl', ['show', '--all', `--property=${unitProperties.join(',')}`, name], signal));
  const [aihub, station, hold, unfinished] = await Promise.all([
    unit('polyforge-aihub.service'), unit('polyforge-station.service'), marker(state, 'hold'), marker(state, 'host-op.json'),
  ]);
  return { services: { aihub, station, hold, unfinished } };
}

export type NativeLinuxHealthOptions = { port: number; installRoot: string; command?: Command };

/** The Mac host's own node probe: where its state directory and the release's CLI live (a test injects `command`).
 * The page port comes from host.json. */
export type NativeTailscaleOptions = { state: string; installRoot: string; command?: Command };

/** The Mac host's own node (the app-supervised tailscaled): its CLI rides the release, its socket separates it from any
 * system Tailscale. The switch off (host.json `tailscaleEnabled === false`) means the node stays down: no row at all. */
export async function nativeTailscaleHealth(options: NativeTailscaleOptions, signal: AbortSignal): Promise<TailscaleHealth | undefined> {
  const run = options.command ?? command;
  let host: { port?: unknown; tailscaleEnabled?: unknown } = {};
  try { host = JSON.parse(readFileSync(join(options.state, 'host/host.json'), 'utf8')); } catch { /* no host.json yet: on by default */ }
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
