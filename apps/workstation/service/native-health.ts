import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { record } from './http.ts';

export type UnitHealth = { active: 'active' | 'inactive' | 'failed' | 'transitioning' | 'not-found' | 'unknown'; enabled: boolean | null };
export type NativeServices = { aihub: UnitHealth; station: UnitHealth; hold: boolean | null; unfinished: boolean | null };
export type TailscaleHealth = 'missing' | 'unavailable' | 'signed-out' | 'not-running' | 'no-certificate' |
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

const unitProperties = ['Id', 'LoadState', 'ActiveState', 'UnitFileState'];
const unknownUnit: UnitHealth = { active: 'unknown', enabled: null };

function readUnit(result: Result, name: string): UnitHealth {
  if (!result || !('stdout' in result)) return unknownUnit;
  const fields = new Map<string, string>();
  for (const line of result.stdout.trim().split('\n')) {
    const at = line.indexOf('=');
    const key = line.slice(0, at);
    if (at < 0 || !unitProperties.includes(key) || fields.has(key)) return unknownUnit;
    fields.set(key, line.slice(at + 1));
  }
  if (fields.get('Id') !== name || fields.size !== unitProperties.length) return unknownUnit;
  // systemd may exit 1 for a missing unit while still printing its properties.
  if ((result.code === undefined || result.code === 1) && fields.get('LoadState') === 'not-found') return { active: 'not-found', enabled: false };
  if (result.code !== undefined || (fields.get('LoadState') !== 'loaded' && fields.get('LoadState') !== 'masked')) return unknownUnit;
  const state = fields.get('ActiveState');
  const active = state === 'active' || state === 'inactive' || state === 'failed' ? state
    : state === 'activating' || state === 'deactivating' || state === 'reloading' || state === 'refreshing' ? 'transitioning' : 'unknown';
  const unitFile = fields.get('UnitFileState');
  return { active, enabled: unitFile === 'enabled' ? true : unitFile !== undefined &&
    ['disabled', 'enabled-runtime', 'masked', 'masked-runtime', 'static'].includes(unitFile) ? false : null };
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

function normalizeDns(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 254) return;
  const dns = value.toLowerCase().replace(/\.$/, '');
  if (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}ts\.net$/.test(dns)) return dns;
}

function readServe(result: Result, dns: string, port: number): TailscaleHealth {
  if (result && 'stdout' in result && result.code === undefined && result.stdout.trim() === 'null') return 'serve-not-ready';
  const doc = json(result);
  if (!doc) return 'serve-unavailable';
  const { TCP = {}, Web = {}, AllowFunnel = {}, Foreground = {} } = doc;
  const tcp = record(TCP), web = record(Web), funnel = record(AllowFunnel), foreground = record(Foreground);
  if (!tcp || !web || !funnel || !foreground || Object.values(funnel).some(value => typeof value !== 'boolean')) return 'serve-unavailable';
  const ready = !Object.keys(foreground).length && [443, 8443].every((external, i) => {
    const listeners = Object.keys(web).filter(key => key.endsWith(`:${external}`));
    const handlers = record(record(web[`${dns}:${external}`])?.Handlers);
    const listener = record(tcp[external]);
    const root = record(handlers?.['/']);
    return listeners.length === 1 && listener?.HTTPS === true && Object.keys(listener).length === 1 && handlers &&
      Object.keys(handlers).length === 1 && root?.Proxy === `http://127.0.0.1:${port + i}` && Object.keys(root).length === 1 &&
      !Object.entries(funnel).some(([key, on]) => on && key.endsWith(`:${external}`));
  });
  return ready ? 'serving' : 'serve-not-ready';
}

export async function nativeLinuxHealth(state: string, port: number, signal: AbortSignal, run = command): Promise<{
  services: NativeServices; tailscale: TailscaleHealth;
}> {
  const unit = async (name: 'polyforge-aihub.service' | 'polyforge-station.service') =>
    readUnit(await run('/usr/bin/systemctl', ['show', '--all', `--property=${unitProperties.join(',')}`, name], signal), name);
  const tailscale = async (): Promise<TailscaleHealth> => {
    const status = await run('/usr/bin/tailscale', ['status', '--json', '--peers=false'], signal);
    if (status && 'missing' in status) return 'missing';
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
    return readServe(await run('/usr/bin/tailscale', ['serve', 'status', '--json'], signal), dns, port);
  };
  const [aihub, station, hold, unfinished, remote] = await Promise.all([
    unit('polyforge-aihub.service'), unit('polyforge-station.service'), marker(state, 'hold'), marker(state, 'host-op.json'), tailscale(),
  ]);
  return { services: { aihub, station, hold, unfinished }, tailscale: remote };
}

export type NativeLinuxHealthOptions = { port: number; command?: Command };
