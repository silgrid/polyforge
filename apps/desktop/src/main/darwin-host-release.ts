import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readlink, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { isDevVersion, parseHostVersion } from '@polyforge/contract';
import { spawnDetached, MAC_HOST_PORT, type DarwinHostPaths } from './darwin-host.ts';
import { buildHostOpArgv, buildHostOpLaunch, parseHostOpEvents, parseHostOpState } from './hostop-transport.ts';
import { newHostOpId, readNativeRelease, type HostOpSource } from '@polyforge/host';
import { pickOffer } from '../shared/native-remote.ts';

const platform = 'darwin/arm64';
const tarName = (version: string) => `polyforge-host-${version}-darwin-arm64.tar`;

export type DarwinArtifact = { version: string; sha256: string; source: { type: 'channel'; url: string } };

/** The installed release `current` points at, or '' before the first install. */
export async function currentRelease(paths: DarwinHostPaths): Promise<string> {
  const target = await readlink(paths.current).catch(() => '');
  return target.startsWith('releases/') ? target.slice('releases/'.length) : '';
}

const run = promisify(execFile);

/**
 * Makes `releases/<version>` from the artifact: fetched to .dl, verified against the digest from the signed envelope,
 * unpacked, stamped with its source, then published by rename.
 */
export async function prepareDarwinRelease(paths: DarwinHostPaths, artifact: DarwinArtifact,
  fetch: (url: string) => Promise<Response>): Promise<string> {
  const { version, sha256, source } = artifact;
  if (!parseHostVersion(version) || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('无效的本机主机包。');
  const final = join(paths.releases, version);
  if (await stat(join(final, '.release.json')).catch(() => undefined)) return final;
  const dl = join(paths.releases, '.dl'), archive = join(dl, tarName(version));
  await mkdir(dl, { recursive: true, mode: 0o700 });
  if (!await stat(archive).catch(() => undefined)) {
    const partial = `${archive}.partial`;
    const response = await fetch(source.url);
    if (!response.ok || !response.body) throw new Error(`下载本机主机包失败（HTTP ${response.status}）。`);
    await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), createWriteStream(partial, { mode: 0o600 }));
    try {
      const release = readNativeRelease(partial, sha256);
      if (release.version !== version || release.platform !== platform) throw new Error('mismatch');
    } catch {
      await rm(partial, { force: true });
      throw new Error('本机主机包校验失败。');
    }
    await rename(partial, archive);
  }
  const staging = `${final}.partial`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { mode: 0o700 });
  await run('/usr/bin/tar', ['-xf', archive, '-C', staging]);
  const metaPath = join(staging, '.release.json');
  const meta = JSON.parse(await readFile(metaPath, 'utf8'));
  await writeFile(metaPath, `${JSON.stringify({ ...meta, source: { type: source.type, sha256 } })}\n`);
  await rename(staging, final);
  await rm(archive, { force: true });
  return final;
}

/** A release another component already staged (its prepared.json); offered only once its directory is in place. */
export async function preparedRelease(paths: DarwinHostPaths): Promise<DarwinArtifact | undefined> {
  const prepared = await readFile(join(paths.hostDir, 'prepared.json'), 'utf8').then(JSON.parse, () => undefined);
  const version = prepared?.version;
  if (typeof version !== 'string' || !parseHostVersion(version) ||
      !await stat(join(paths.releases, version, '.release.json')).catch(() => undefined)) return undefined;
  const { source } = JSON.parse(await readFile(join(paths.releases, version, '.release.json'), 'utf8'));
  if (source?.type !== 'channel' || typeof source.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(source.sha256)) return undefined;
  return { version, sha256: source.sha256, source: { type: 'channel', url: '' } };
}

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
  aihubPort: (paths: DarwinHostPaths) => Promise<number> = macAihubPort): Promise<DarwinOp> {
  const id = newHostOpId(4);
  const sourceOf = async (v: string): Promise<HostOpSource> =>
    JSON.parse(await readFile(join(paths.releases, v, '.release.json'), 'utf8')).source;
  const client = 'mac-app';
  if (kind === 'uninstall') return { id, kind, from: version, releaseDir: join(paths.releases, version), releaseSource: await sourceOf(version), client };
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
 * offers the channel's package when the installed host is not a development build (reinstall); a staged release
 * stays only when it is the very version chosen here. */
export function localHostOffer(current: string, clientVersion: string, channel?: DarwinArtifact,
  prepared?: DarwinArtifact): DarwinArtifact | undefined {
  const devClient = isDevVersion(clientVersion);
  const candidate = channel && isDevVersion(channel.version) === devClient ? channel : undefined;
  const reinstall = devClient && current !== '' && !isDevVersion(current);
  if (!reinstall && current !== '' && !parseHostVersion(current)) return undefined;
  const offer = reinstall ? candidate : pickOffer(current, candidate);
  if (!offer) return undefined;
  return prepared?.version === offer.version && isDevVersion(prepared.version) === devClient ? prepared : offer;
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

/** Whether the host's last finished operation was an upgrade to this very package that rolled back: as on a remote host,
 * the card does not offer it again by itself. An unreadable record says no. */
export async function rolledBackLast(paths: DarwinHostPaths, { version, sha256 }: DarwinArtifact): Promise<boolean> {
  try {
    const last = parseHostOpState(await readFile(join(paths.hostDir, 'host-op.last.json'), 'utf8'));
    return last.kind === 'upgrade' && last.to === version && last.source?.sha256 === sha256 &&
      (await readDarwinOp(paths, last.id)).done === 'rolled-back';
  } catch { return false; }
}
