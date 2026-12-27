import { execFile } from 'node:child_process';
import { readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isDevVersion, parseHostVersion } from '@polyforge/contract';
import { spawnDetached, MAC_HOST_PORT, type DarwinHostPaths } from './darwin-host.ts';
import { buildHostOpArgv, buildHostOpLaunch } from './hostop-transport.ts';
import { newHostOpId, parseHostOpEvents, parseHostOpState, type HostOpSource, type HostRelease } from '@polyforge/host';
import { pickOffer } from '../shared/native-remote.ts';

/** The installed release `current` points at, or '' before the first install. */
export async function currentRelease(paths: DarwinHostPaths): Promise<string> {
  const target = await readlink(paths.current).catch(() => '');
  return target.startsWith('releases/') ? target.slice('releases/'.length) : '';
}

const run = promisify(execFile);

export type DarwinOp = Parameters<typeof buildHostOpArgv>[0];

/** Whether a port has a listener on this Mac: lsof names it, and its own absence counts as free. */
export type AihubPortProbe = (port: number) => Promise<boolean>;

/** The install request's AIHub port: what host.json already recorded, or the first port lsof sees free from 8420 up.
 * A reinstall keeps the recorded port (hostop refuses a different one); a first install moves past busy ports. */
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

/** The operation for installing or upgrading to `version`, or rolling back to previous.json's version. */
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

/** The local host's offer from the secured channel package: a development client accepts only development builds and
 * offers the channel's package when the installed host is not a development build (reinstall). */
export function localHostOffer(current: string, clientVersion: string, channel?: HostRelease): HostRelease | undefined {
  const devClient = isDevVersion(clientVersion);
  const candidate = channel && isDevVersion(channel.version) === devClient ? channel : undefined;
  if (devClient && current !== '' && !isDevVersion(current)) return candidate;
  if (current !== '' && !parseHostVersion(current)) return undefined;
  return pickOffer(current, candidate);
}

/** hostop's own process handle: its exit or spawn-error event, all operate() needs to see it never came up. */
export type OpChild = { once(event: 'exit' | 'error', listener: () => void): unknown };
export type OpLaunch = (argv: readonly string[], logFile: string) => OpChild | void;

/** Starts the operation's hostop from its own release, outside the app's process group, its output in hostop.log;
 * the child (its exit event) goes back to the caller. */
export function startDarwinOp(paths: DarwinHostPaths, op: DarwinOp, launch: OpLaunch =
  (argv, logFile) => spawnDetached(argv, logFile)): OpChild | void {
  return launch(buildHostOpLaunch('local', buildHostOpArgv(op)).argv, join(paths.hostDir, 'logs', 'hostop.log'));
}

/** The readdress operation: the bare ts.net name becomes the station's origins, and hostop restarts the station
 * through the hold file. `from` is the current release, whose hostop runs the operation. */
export async function darwinReaddress(paths: DarwinHostPaths, address: string): Promise<DarwinOp> {
  const version = await currentRelease(paths);
  if (!version) throw new Error('本机主机未安装。');
  const id = newHostOpId(4);
  return { id, kind: 'readdress', from: version, address, releaseDir: join(paths.releases, version),
    releaseSource: JSON.parse(await readFile(join(paths.releases, version, '.release.json'), 'utf8')).source, client: 'mac-app' };
}

export type DarwinOpView = { done?: 'committed' | 'rolled-back' | 'failed'; step?: string; code?: string };

/** Reads the operation's record and event log in hostop's own format; the result is the last event only. A record of another operation says nothing of this one. */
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
