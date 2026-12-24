import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readlinkSync, rmSync, writeSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { releaseVersion } from '@polyforge/contract';
import { write as writeAtomic } from '@polyforge/kernel';
import {
  SERVICE_START_MARKER_RE, isHostOpOwnerAlive, openHostLog, processOwner, probeHubAt, rotateHostLogWhileRunning,
  superviseHost, type HostOpOwner, type HostStartResult, type HostStatus, type ServiceCommand, type ServiceRecord,
  type ServiceSpec,
} from '@polyforge/host';
import { OpError } from './operations.ts';
import { readHostOp } from './state.ts';
import type { Account } from './linux.ts';
export const systemPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
export const versionName = (s: string) => s.length <= 64 && releaseVersion.test(s);
const STATION_STOP_MS = 95_000, AIHUB_STOP_MS = 20_000, START_TIMEOUT_MS = 120_000, SUPERVISOR_STOP_MS = 120_000;
const PORT_STOP_MS = 10_000, LAUNCH_WAIT_MS = 10_000;
export type HostPaths = { install: string; state: string; entry: string };
export type SupervisorRecord = HostOpOwner & { v: 1; startedAt: string; version: string; services: Record<string, ServiceRecord> };
export interface SupervisedServices {
  lang: string;
  /** The platform's own tool directories, searched after `~/.local/bin`. */
  toolDirs?: readonly string[];
  start(port: number): Promise<void>; stop(port: number): Promise<void>;
  isActive(port: number): Promise<boolean>; restartIdentity(port: number): Promise<string | null>;
}
export type SupervisorDeps = {
  owner?(pid: number): HostOpOwner | undefined; alive?(owner: HostOpOwner): boolean;
  kill?(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void; sleep?(ms: number): Promise<void>; now?(): number;
  probePort?(port: number): Promise<boolean>; launch?(account: Account, paths: HostPaths): void;
  stopTimeouts?: Partial<{ station: number; aihub: number; supervisor: number; ports: number }>;
  startTimeoutMs?: number; launchWaitMs?: number;
};
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const validPid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const validService = (value: unknown): value is ServiceRecord => {
  const record = object(value);
  return !!record && validPid(record.pid) && typeof record.pidStart === 'string' && typeof record.startedAt === 'string';
};
const safeAlive = (alive: (owner: HostOpOwner) => boolean, owner: HostOpOwner): boolean => {
  try { return alive(owner); } catch { return false; }
};
function pathExists(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error;
  }
}
const regularFile = (path: string): boolean => { try { return lstatSync(path).isFile(); } catch { return false; } };
export function readCurrentVersion(install: string): string | undefined {
  try {
    const target = readlinkSync(join(install, 'current'));
    const version = target.slice('releases/'.length);
    return target === `releases/${version}` && versionName(version) ? version : undefined;
  } catch { return undefined; }
}
export function readSupervisor(hostDir: string): SupervisorRecord | undefined {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(join(hostDir, 'supervisor.json'), 'utf8')); } catch { return undefined; }
  const record = object(raw);
  if (!record || record.v !== 1 || !validPid(record.pid) || typeof record.pidStart !== 'string' ||
      typeof record.bootId !== 'string' || typeof record.startedAt !== 'string' || typeof record.version !== 'string') return undefined;
  const services: Record<string, ServiceRecord> = {};
  for (const [name, value] of Object.entries(object(record.services) ?? {})) {
    if (!validService(value)) return undefined;
    services[name] = value;
  }
  return { v: 1, pid: record.pid, pidStart: record.pidStart, bootId: record.bootId, startedAt: record.startedAt, version: record.version, services };
}
export function liveSupervisor(hostDir: string): SupervisorRecord | undefined {
  const record = readSupervisor(hostDir);
  return record && safeAlive(isHostOpOwnerAlive, record) ? record : undefined;
}
export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#') || line.indexOf('=') <= 0) continue;
    const eq = line.indexOf('='), key = line.slice(0, eq);
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) env[key] = line.slice(eq + 1);
  }
  return env;
}
function readEnvFile(path: string): Record<string, string> {
  try { return parseEnvFile(readFileSync(path, 'utf8')); } catch { return {}; }
}
export function readHostSettings(state: string): { port: number; aihubPort: number } {
  let port = 30141, aihubPort = 8420;
  try {
    const config = object(JSON.parse(readFileSync(join(state, 'host', 'host.json'), 'utf8')));
    if (config && Number.isInteger(config.port) && config.port! >= 1 && config.port! <= 65535) port = config.port as number;
    if (config && Number.isInteger(config.aihubPort) && config.aihubPort! >= 1 && config.aihubPort! <= 65535) aihubPort = config.aihubPort as number;
  } catch { /* defaults apply until a host configuration exists */ }
  return { port, aihubPort };
}
export function logTail(hostDir: string, name: 'supervisor' | 'station' | 'aihub'): string {
  let fd: number;
  try { fd = openSync(join(hostDir, 'logs', `${name}.log`), 'r'); } catch { return ''; }
  try {
    const size = fstatSync(fd).size, length = Math.min(size, 64 * 1024);
    if (length <= 0) return '';
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    if (lines.at(-1) === '') lines.pop();
    const text = lines.slice(-20).join('\n');
    return text.length <= 8000 ? text : text.slice(-8000);
  } catch { return ''; } finally { closeSync(fd); }
}
export function stationIssueFromLog(hostDir: string): string | undefined {
  let text: string;
  try { text = readFileSync(join(hostDir, 'logs', 'station.log'), 'utf8'); } catch { return undefined; }
  const lines = text.split('\n');
  let marker = lines.findLastIndex(line => SERVICE_START_MARKER_RE.test(line));
  if (marker < 0) return undefined;
  for (let i = lines.length - 1; i > marker; i--) {
    const at = lines[i].indexOf('pf daemon: ');
    if (at < 0) continue;
    const issue = lines[i].slice(at).trim();
    return issue.length <= 400 ? issue : `${issue.slice(0, 397)}...`;
  }
  return undefined;
}
export function probePort(port: number, timeoutMs = 500): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false);
  return new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port });
    let settled = false;
    const done = (open: boolean) => { if (settled) return; settled = true; socket.destroy(); resolve(open); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}
export function serviceSpecs(account: Account, paths: HostPaths): ServiceSpec[] {
  const hostDir = join(paths.state, 'host'), { aihubPort } = readHostSettings(paths.state);
  const releaseDir = () => {
    const version = readCurrentVersion(paths.install);
    return version === undefined ? undefined : join(paths.install, 'releases', version);
  };
  return [
    {
      name: 'aihub',
      ready: probeHubAt(aihubPort),
      stopTimeoutMs: AIHUB_STOP_MS,
      command(): ServiceCommand | undefined {
        const dir = releaseDir();
        if (!dir) return undefined;
        const envFile = readEnvFile(join(hostDir, 'aihub.env'));
        const listen = envFile.PF_AIHUB_LISTEN ?? `127.0.0.1:${aihubPort}`;
        return {
          file: '/bin/sh',
          args: ['-c', 'umask 0077; exec "$@"', 'polyforge-supervisor', join(dir, 'bin/pf'), 'aihub',
            '--data-dir', join(paths.state, 'aihub', 'data'), '--listen', listen],
          options: { cwd: '/', env: { HOME: account.home, PATH: systemPath, LANG: 'C.UTF-8', PF_AIHUB_BUILTIN: '1', ...envFile } },
        };
      },
    },
    {
      name: 'station',
      after: 'aihub',
      stopTimeoutMs: STATION_STOP_MS,
      command(): ServiceCommand | undefined {
        const dir = releaseDir();
        if (!dir) return undefined;
        return {
          file: '/bin/sh',
          args: ['-c', 'umask 0022; ulimit -n 65536 2>/dev/null || ulimit -n "$(ulimit -Hn)"; exec "$@"', 'polyforge-supervisor',
            join(dir, 'runtime/bin/node'), join(dir, 'station/station.mjs')],
          options: { cwd: '/', env: { HOME: account.home, ...readEnvFile(join(hostDir, 'station.env')) } },
        };
      },
    },
  ];
}
function appendLog(file: string, line: string): void {
  try { const fd = openHostLog(file); try { writeSync(fd, `${line}\n`); } finally { closeSync(fd); } }
  catch { /* a log write never blocks supervision */ }
}
async function waitFor(check: () => Promise<boolean>, timeoutMs: number,
  deps: { now?(): number; sleep?(ms: number): Promise<void> }, intervalMs = 1000): Promise<boolean> {
  const now = deps.now ?? Date.now, pause = deps.sleep ?? sleep, deadline = now() + timeoutMs;
  for (;;) {
    try { if (await check()) return true; } catch { /* a probe error is not readiness */ }
    if (now() >= deadline) return false;
    await pause(Math.min(intervalMs, Math.max(0, deadline - now())));
  }
}
async function waitDead(owner: HostOpOwner, timeoutMs: number,
  deps: { now?(): number; sleep?(ms: number): Promise<void> }, alive: (owner: HostOpOwner) => boolean): Promise<boolean> {
  const now = deps.now ?? Date.now, pause = deps.sleep ?? sleep, deadline = now() + timeoutMs;
  for (;;) {
    if (!safeAlive(alive, owner)) return true;
    if (now() >= deadline) return false;
    await pause(Math.min(200, Math.max(1, deadline - now())));
  }
}
async function stopStaleServices(record: SupervisorRecord | undefined, deps: SupervisorDeps,
  timeouts: { station: number; aihub: number }): Promise<void> {
  if (!record) return;
  const alive = deps.alive ?? isHostOpOwnerAlive;
  const kill = deps.kill ?? ((pid: number, signal: 'SIGTERM' | 'SIGKILL') => process.kill(pid, signal));
  for (const name of ['station', 'aihub'] as const) {
    const service = record.services[name];
    if (!service) continue;
    const owner: HostOpOwner = { pid: service.pid, pidStart: service.pidStart, bootId: record.bootId };
    if (!safeAlive(alive, owner)) continue;
    try { kill(service.pid, 'SIGTERM'); } catch { /* already gone */ }
    if (await waitDead(owner, timeouts[name], deps, alive)) continue;
    try { kill(service.pid, 'SIGKILL'); } catch { /* already gone */ }
    await waitDead(owner, Math.min(5_000, Math.max(200, timeouts[name])), deps, alive);
  }
}
function setHold(hostDir: string, enabled: boolean): void {
  const path = join(hostDir, 'hold');
  if (enabled) {
    const fd = openSync(path, 'a', 0o600);
    try { chmodSync(path, 0o600); } finally { closeSync(fd); }
  } else if (pathExists(path)) rmSync(path, { force: true });
}
export function launchSupervisor(account: Account, paths: HostPaths): void {
  const logFile = join(paths.state, 'host', 'logs', 'supervisor.log'), fd = openHostLog(logFile);
  try {
    const child = spawn('/usr/bin/setsid', ['-f', '/usr/bin/nohup',
      join(paths.install, 'current/runtime/bin/node'), join(paths.install, 'current/hostop/hostop.mjs'),
      'supervise', '--state', paths.state],
    { cwd: '/', env: { HOME: account.home, PATH: systemPath }, stdio: ['ignore', fd, fd], detached: true });
    child.on('error', error => appendLog(logFile, `supervisor launch failed: ${error.message}`));
    child.unref();
  } finally { closeSync(fd); }
}
export async function supervise(account: Account, paths: HostPaths, deps: SupervisorDeps = {}): Promise<number> {
  const hostDir = join(paths.state, 'host');
  let dir;
  try { dir = lstatSync(hostDir); } catch { throw new OpError('hostop-state-invalid'); }
  if (!dir.isDirectory()) throw new OpError('hostop-state-invalid');
  const lockFd = openSync(join(hostDir, 'supervisor.lock'), 'a', 0o600);
  const flock = spawnSync('/usr/bin/flock', ['-n', '-x', '3'], { stdio: ['ignore', 'ignore', 'pipe', lockFd] });
  if (flock.error) { closeSync(lockFd); throw flock.error; }
  if (flock.status !== 0) { closeSync(lockFd); return 0; }
  try { fchmodSync(lockFd, 0o600); } catch { /* the lock still works on a wider mode */ }
  const ownerOf = deps.owner ?? processOwner, owner = ownerOf(process.pid), version = readCurrentVersion(paths.install);
  if (!owner || !version) throw new OpError('hostop-state-invalid');
  const logDir = join(hostDir, 'logs'), logFile = join(logDir, 'supervisor.log');
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const log = (line: string) => appendLog(logFile, line);
  const previous = readSupervisor(hostDir);
  const record: SupervisorRecord = { v: 1, pid: owner.pid, bootId: owner.bootId, pidStart: owner.pidStart,
    startedAt: new Date().toISOString(), version, services: previous?.services ?? {} };
  const save = (services: Record<string, ServiceRecord>) => {
    record.services = services;
    writeAtomic(join(hostDir, 'supervisor.json'), Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'), 0o600);
  };
  save(record.services);
  await stopStaleServices(previous, deps, {
    station: deps.stopTimeouts?.station ?? STATION_STOP_MS, aihub: deps.stopTimeouts?.aihub ?? AIHUB_STOP_MS,
  });
  save({});
  log(`supervisor started pid=${owner.pid} version=${version}`);
  const host = superviseHost(serviceSpecs(account, paths), {
    holdPath: join(hostDir, 'hold'), logDir,
    onCrashLoop: service => log(`service ${service} crash loop`), onServices: save,
  }, { pidStart: pid => ownerOf(pid)?.pidStart });
  const timer = setInterval(() => {
    try { rotateHostLogWhileRunning(logFile); } catch { /* absent until first write */ }
  }, 200);
  await new Promise<void>(resolve => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true; clearInterval(timer);
      void host.quit().then(() => { log('supervisor stopped'); resolve(); });
    };
    process.once('SIGTERM', stop); process.once('SIGINT', stop);
  });
  return 0;
}
function readHostOpStatus(hostDir: string) {
  try {
    const state = readHostOp(hostDir);
    return state && { id: state.id, kind: state.kind, phase: state.phase, step: state.step, attempt: state.attempt,
      client: state.client, ownerAlive: safeAlive(isHostOpOwnerAlive, state) };
  } catch { return null; }
}
export type StatusDeps = { probePort?(port: number): Promise<boolean> };
export async function hostStatus(account: Account, paths: HostPaths, deps: StatusDeps = {}): Promise<HostStatus> {
  const hostDir = join(paths.state, 'host'), current = readCurrentVersion(paths.install) ?? null;
  const installed = current !== null && regularFile(join(hostDir, 'host.json'));
  const record = readSupervisor(hostDir), live = record && safeAlive(isHostOpOwnerAlive, record) ? record : undefined;
  const service = (name: 'aihub' | 'station') => {
    const entry = record?.services[name];
    if (!record || !entry || !safeAlive(isHostOpOwnerAlive, { pid: entry.pid, pidStart: entry.pidStart, bootId: record.bootId })) return { running: false };
    return { running: true, pid: entry.pid, startedAt: entry.startedAt };
  };
  const { port, aihubPort } = readHostSettings(paths.state), probe = deps.probePort ?? probePort;
  const [page, preview, hub] = await Promise.all([probe(port), probe(port + 1), probe(aihubPort)]);
  const issue = stationIssueFromLog(hostDir);
  return {
    v: 1, account: account.uid === 0 ? 'root' : 'account', installed, current, hold: regularFile(join(hostDir, 'hold')),
    hostOp: readHostOpStatus(hostDir),
    supervisor: live ? { running: true, pid: live.pid, startedAt: live.startedAt, version: live.version } : { running: false },
    services: { aihub: service('aihub'), station: service('station') },
    ports: { page: { port, listening: page }, preview: { port: port + 1, listening: preview }, aihub: { port: aihubPort, listening: hub } },
    logs: { supervisor: logTail(hostDir, 'supervisor'), station: logTail(hostDir, 'station'), aihub: logTail(hostDir, 'aihub') },
    ...(issue === undefined ? {} : { stationIssue: issue }),
  };
}
export async function startHost(account: Account, paths: HostPaths, deps: SupervisorDeps = {}): Promise<HostStartResult> {
  const hostDir = join(paths.state, 'host');
  if (liveSupervisor(hostDir)) return { started: false, reason: 'already-running' };
  if (regularFile(join(hostDir, 'hold'))) return { started: false, reason: 'hold' };
  if (pathExists(join(hostDir, 'host-op.json'))) return { started: false, reason: 'operation' };
  if (readCurrentVersion(paths.install) === undefined || !regularFile(join(hostDir, 'host.json'))) return { started: false, reason: 'not-installed' };
  (deps.launch ?? launchSupervisor)(account, paths);
  const live = await waitFor(() => Promise.resolve(!!liveSupervisor(hostDir)), deps.launchWaitMs ?? LAUNCH_WAIT_MS, deps, 100);
  return live ? { started: true } : { started: false, reason: 'launch-failed' };
}
export function createSupervisedServices(account: Account, paths: HostPaths, deps: SupervisorDeps = {}): SupervisedServices {
  const hostDir = join(paths.state, 'host'), probe = deps.probePort ?? probePort, alive = deps.alive ?? isHostOpOwnerAlive;
  const kill = deps.kill ?? ((pid: number, signal: 'SIGTERM' | 'SIGKILL') => process.kill(pid, signal));
  const launch = deps.launch ?? ((owner: Account, target: HostPaths) => launchSupervisor(owner, target));
  const stationMs = deps.stopTimeouts?.station ?? STATION_STOP_MS, hubMs = deps.stopTimeouts?.aihub ?? AIHUB_STOP_MS;
  const supervisorMs = deps.stopTimeouts?.supervisor ?? SUPERVISOR_STOP_MS, portsMs = deps.stopTimeouts?.ports ?? PORT_STOP_MS;
  const startMs = deps.startTimeoutMs ?? START_TIMEOUT_MS;
  return {
    lang: readEnvFile(join(hostDir, 'station.env')).LANG ?? 'C.UTF-8',
    async start(port) {
      if (!liveSupervisor(hostDir)) launch(account, paths);
      if (!await waitFor(() => probe(port), startMs, deps, 1000)) throw new OpError('hostop-start-timeout');
    },
    async stop(port) {
      setHold(hostDir, true);
      const record = readSupervisor(hostDir);
      if (record && safeAlive(alive, record)) {
        try { kill(record.pid, 'SIGTERM'); } catch { /* already gone */ }
        if (!await waitDead(record, supervisorMs, deps, alive)) throw new OpError('hostop-supervisor-stop-timeout');
      }
      await stopStaleServices(readSupervisor(hostDir), { ...deps, alive, kill }, { station: stationMs, aihub: hubMs });
      const { aihubPort } = readHostSettings(paths.state);
      const closed = await waitFor(async () => !await probe(port) && !await probe(aihubPort), portsMs, deps, 200);
      if (!closed) throw new OpError('hostop-supervisor-stop-timeout');
    },
    isActive: port => probe(port),
    async restartIdentity() {
      const record = readSupervisor(hostDir);
      if (!record || !safeAlive(alive, record)) return null;
      const hub = record.services.aihub, station = record.services.station;
      if (!hub || !station ||
          !safeAlive(alive, { pid: hub.pid, pidStart: hub.pidStart, bootId: record.bootId }) ||
          !safeAlive(alive, { pid: station.pid, pidStart: station.pidStart, bootId: record.bootId })) return null;
      return `${station.pid}:${station.pidStart}/${hub.pid}:${hub.pidStart}`;
    },
  };
}
