import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isDevVersion, parseHostVersion } from '@polyforge/contract';
import { spawnDetached, MAC_HOST_PORT, type DarwinHostPaths } from './darwin-host.ts';
import { buildHostOpArgv, buildHostOpLaunch } from './hostop-transport.ts';
import { newHostOpId, parseHostOpEvents, parseHostOpState, readCurrentRelease, type HostOpSource, type HostRelease } from '@polyforge/host';
import { pickOffer } from './native-remote.ts';

export async function currentRelease(paths: DarwinHostPaths): Promise<string> {
  return readCurrentRelease(paths.install) ?? '';
}

const run = promisify(execFile);

export type DarwinOp = Parameters<typeof buildHostOpArgv>[0];

export type AihubPortProbe = (port: number) => Promise<boolean>;

export async function macAihubPort(paths: DarwinHostPaths, probe: AihubPortProbe = async port =>
  run('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN']).then(() => true, () => false)): Promise<number> {
  const recorded = await readFile(join(paths.hostDir, 'host.json'), 'utf8').then(value => {
    const aihubPort = (JSON.parse(value) as { aihubPort?: unknown }).aihubPort;
    return typeof aihubPort === 'number' && Number.isInteger(aihubPort) && aihubPort >= 1024 && aihubPort <= 65534 ? aihubPort : undefined;
  }, () => undefined);
  if (recorded !== undefined) return recorded;
  for (let candidate = 8420; candidate <= 8459; candidate++) if (!await probe(candidate)) return candidate;
  throw new Error('8420–8459 内没有空闲的 AIHub 端口；请释放端口后重试。');
}

export async function darwinOp(paths: DarwinHostPaths, kind: 'install' | 'upgrade' | 'rollback' | 'uninstall', version: string,
  aihubPort: (paths: DarwinHostPaths) => Promise<number> = macAihubPort, deleteData = false): Promise<DarwinOp> {
  const id = newHostOpId(4);
  const sourceOf = async (v: string): Promise<HostOpSource> =>
    JSON.parse(await readFile(join(paths.releases, v, '.release.json'), 'utf8')).source;
  const client = 'mac-app';
  if (kind === 'uninstall') return { id, kind, from: version, releaseDir: join(paths.releases, version), releaseSource: await sourceOf(version), client,
    ...(deleteData && { deleteData }) };
  if (kind !== 'rollback') {
    const releaseDir = join(paths.releases, version);
    const releaseSource = await sourceOf(version);
    return kind === 'install' ? { id, kind, to: version, releaseDir, releaseSource, client, port: MAC_HOST_PORT, aihubPort: await aihubPort(paths) } :
      { id, kind, to: version, releaseDir, releaseSource, client };
  }
  const previous = JSON.parse(await readFile(join(paths.hostDir, 'previous.json'), 'utf8'));
  return { id, kind, to: previous.version, snapshot: previous.snapshot, releaseDir: join(paths.releases, previous.current),
    releaseSource: await sourceOf(previous.current), targetSource: await sourceOf(previous.version), client };
}

export function localHostOffer(current: string, clientVersion: string, channel?: HostRelease): HostRelease | undefined {
  const devClient = isDevVersion(clientVersion);
  const candidate = channel && isDevVersion(channel.version) === devClient ? channel : undefined;
  if (devClient && current !== '' && !isDevVersion(current)) return candidate;
  if (current !== '' && !parseHostVersion(current)) return undefined;
  return pickOffer(current, candidate);
}

export type OpChild = { once(event: 'exit' | 'error', listener: () => void): unknown };
export type OpLaunch = (argv: readonly string[], logFile: string) => OpChild | void;

export function startDarwinOp(paths: DarwinHostPaths, op: DarwinOp, launch: OpLaunch =
  (argv, logFile) => spawnDetached(argv, logFile)): OpChild | void {
  return launch(buildHostOpLaunch('local', buildHostOpArgv(op)).argv, join(paths.hostDir, 'logs', 'hostop.log'));
}

export async function darwinReaddress(paths: DarwinHostPaths, address: string): Promise<DarwinOp> {
  const version = await currentRelease(paths);
  if (!version) throw new Error('本机主机未安装。');
  const id = newHostOpId(4);
  return { id, kind: 'readdress', from: version, address, releaseDir: join(paths.releases, version),
    releaseSource: JSON.parse(await readFile(join(paths.releases, version, '.release.json'), 'utf8')).source, client: 'mac-app' };
}

export type DarwinOpView = { done?: 'committed' | 'rolled-back' | 'failed'; step?: string; code?: string };

export async function readDarwinOp(paths: DarwinHostPaths, id: string): Promise<DarwinOpView> {
  const events = parseHostOpEvents(await readFile(join(paths.hostDir, 'ops', `${id}.jsonl`), 'utf8').catch(() => ''));
  const last = events.at(-1);
  if (last && (last.ev === 'committed' || last.ev === 'rolled-back' || last.ev === 'failed')) {
    return { done: last.ev, ...(last.code && { code: last.code }) };
  }
  const text = await readFile(paths.hostOp, 'utf8').catch(() => null);
  const record = text ? parseHostOpState(text) : undefined;
  return { step: record?.id === id ? record.step : last?.step };
}
