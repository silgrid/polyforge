import { object as record } from '@polyforge/contract';
import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

export type UnitHealth = { active: 'active' | 'inactive' | 'failed' | 'transitioning' | 'unknown'; enabled: boolean | null };
export type NativeServices = { aihub: UnitHealth; station: UnitHealth; hold: boolean | null; unfinished: boolean | null };
export type TailscaleHealth = 'unavailable' | 'signed-out' | 'not-running' | 'no-certificate' |
  'serve-unavailable' | 'serve-not-ready' | 'serving';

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

function json(result: Result) {
  if (!result || !('stdout' in result) || result.code !== undefined) return;
  try { return record(JSON.parse(result.stdout)); } catch { return undefined; }
}

const normalizeDns = (value: unknown) => typeof value === 'string' ? value.toLowerCase().replace(/\.$/, '') : undefined;

function readServe(result: Result, dns: string, port: number): TailscaleHealth {
  if (result && 'stdout' in result && result.code === undefined && result.stdout.trim() === 'null') return 'serve-not-ready';
  const doc = json(result);
  if (!doc) return 'serve-unavailable';
  const proxies = (external: number) => record(record(record(record(doc.Web)?.[`${dns}:${external}`])?.Handlers)?.['/'])?.Proxy;
  return proxies(443) === `http://127.0.0.1:${port}` && proxies(8443) === `http://127.0.0.1:${port + 1}` ? 'serving' : 'serve-not-ready';
}

export async function nativeLinuxHealth(state: string, port: number, installRoot: string, signal: AbortSignal, run = command): Promise<{
  services: NativeServices; tailscale: TailscaleHealth;
}> {
  const unit = async (name: 'polyforge-aihub.service' | 'polyforge-station.service') =>
    readUnit(await run('/usr/bin/systemctl', ['show', '--all', `--property=${unitProperties.join(',')}`, name], signal));
  const tailscale = async (): Promise<TailscaleHealth> => {
    // The host's own node: its CLI rides the release's Bundle, its socket separates it from any system Tailscale.
    const cli = join(installRoot, 'current/tailscale/tailscale');
    const socket = ['--socket', join(state, 'tailscale/tailscaled.sock')];
    const status = await run(cli, [...socket, 'status', '--json', '--peers=false'], signal);
    const doc = json(status);
    if (doc?.BackendState === 'NeedsLogin') return 'signed-out';
    if (doc?.BackendState === 'Stopped' || doc?.BackendState === 'Starting' || doc?.BackendState === 'NeedsMachineAuth') return 'not-running';
    if (doc?.BackendState !== 'Running') return 'unavailable';
    const self = record(doc.Self);
    if (!self || typeof self.DNSName !== 'string') return 'unavailable';
    const dns = normalizeDns(self.DNSName);
    const domains = doc.CertDomains ?? [];
    if (!Array.isArray(domains) || domains.some(value => typeof value !== 'string')) return 'unavailable';
    if (!dns || !domains.some(value => normalizeDns(value) === dns)) return 'no-certificate';
    signal.throwIfAborted();
    return readServe(await run(cli, [...socket, 'serve', 'status', '--json'], signal), dns, port);
  };
  const [aihub, station, hold, unfinished, remote] = await Promise.all([
    unit('polyforge-aihub.service'), unit('polyforge-station.service'), marker(state, 'hold'), marker(state, 'host-op.json'), tailscale(),
  ]);
  return { services: { aihub, station, hold, unfinished }, tailscale: remote };
}

export type NativeLinuxHealthOptions = { port: number; installRoot: string; command?: Command };
