import { channelsFrom, isDevVersion, newerRelease, type ChannelName, type HostUpdateCandidate, type HostUpdateProgress } from '@polyforge/contract';
import { failure, messageOf } from '@polyforge/kernel';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { channelOf, channelUrl, newestOnChannels, webFetch, type Channel } from './channel.ts';
import { prepareHostRelease, type HostRelease } from './host-release.ts';
import { isHostOpOwnerAlive } from './hostop/platform.ts';
import { newHostOpId, parseHostOpEvents, parseHostOpState } from './hostop/wire.ts';
import { nativeFilename } from './native-layout.ts';
import { networkReason } from './tool-install.ts';

function thisPlatform(): HostRelease['platform'] {
  if (process.platform === 'darwin') return 'darwin/arm64';
  return process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
}

export type HostUpdate = ReturnType<typeof createHostUpdate>;

/**
 * A host's update of itself, from its own page: a click downloads the newest version of the host's channel
 * and starts that version's `hostop upgrade`, which outlives this station. Nothing is fetched before a click.
 */
export function createHostUpdate({ installRoot, state, version: current, platform = thisPlatform(), request = fetch, channel = channelOf }: {
  installRoot: string; state: string; version: string; platform?: HostRelease['platform']; request?: typeof fetch; channel?: (name: ChannelName) => Channel;
}) {
  const [os, arch] = platform.split('/');
  const channels = channelsFrom(isDevVersion(current) ? 'dev' : current.includes('-') ? 'rc' : 'release').map(channel);
  const stop = new AbortController();
  /** The last click, until hostop writes its first event. */
  let click: { op: HostUpdateProgress['op']; reason?: string; download?: HostUpdateProgress['download'] } | undefined;
  let starting: Promise<void> | undefined;

  function text(...path: string[]) {
    try { return readFileSync(join(state, 'host', ...path), 'utf8'); } catch { return ''; }
  }
  function record(name: string) {
    const saved = text(name);
    return saved ? parseHostOpState(saved) : undefined;
  }
  const eventsOf = (id: string) => parseHostOpEvents(text('ops', `${id}.jsonl`));

  /** The channel's version when this host can take it: newer, and not the very package its last operation rolled back; a cancelled operation is not a rollback. */
  async function newest(): Promise<HostRelease & { channel: ChannelName } | undefined> {
    const found = await newestOnChannels(webFetch((url, init) => request(url, { ...init, signal: AbortSignal.any([init.signal!, stop.signal]) })),
      channels, `bundle/${os}-${arch}/manifest.json`, 'native-host', () => true);
    if (!found || !newerRelease(found.payload.version, current)) return;
    const { version } = found.payload, sha256 = found.payload.sha256 as string;
    const last = record('host-op.last.json');
    if (last?.kind === 'upgrade' && last.to === version && last.source?.sha256 === sha256) {
      const end = eventsOf(last.id).at(-1);
      if (end?.ev === 'rolled-back' && end.code !== 'cancelled') return;
    }
    return { version, sha256, platform, channel: found.channel.name as ChannelName,
      url: channelUrl(`bundle/${os}-${arch}/${version}/${nativeFilename(version, arch, os)}`, found.channel) };
  }

  function progress(): HostUpdateProgress | null {
    // Read before the records: once hostop wrote an event of the click, they name the click's operation.
    const begun = click && eventsOf(click.op.id).length > 0;
    const active = record('host-op.json');
    if (!active && click && !begun) return { status: click.reason ? 'failed' : 'running', ...click, events: [] };
    const op = active ?? record('host-op.last.json');
    if (op?.kind !== 'upgrade') return null;
    // Asked before the events are read: a process that is gone has written its last one.
    const running = active && isHostOpOwnerAlive(active);
    const events = eventsOf(op.id), end = events.at(-1)?.ev;
    const view = { op: { id: op.id, kind: op.kind, to: op.to! }, events: events.slice(-40) };
    if (running) return { status: 'running', ...view };
    if (end === 'committed' || end === 'rolled-back') return { status: end, ...view };
    return { status: 'failed', ...active && { interrupted: true, reason: '更新中断，请在电脑上续跑。' }, ...view };
  }

  async function run(update: NonNullable<typeof click>, release: HostRelease) {
    try {
      const dir = await prepareHostRelease(join(installRoot, 'releases'), release, { signal: stop.signal, request,
        progress: (received, total = update.download?.total) => { update.download = { received, total }; } });
      const child = spawn(join(dir, 'runtime/bin/node'), [join(dir, 'hostop/hostop.mjs'),
        'upgrade', '--op', update.op.id, '--to', release.version, '--client', 'page'],
      { cwd: '/', env: { HOME: homedir(), PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' }, stdio: 'ignore', detached: true });
      child.unref();
      // Shown only while hostop has written nothing of its own (progress): it ended before it began the operation.
      child.once('exit', code => { if (code) update.reason = `更新程序没有启动成功（退出码 ${code}），请再点一次。`; });
      await once(child, 'spawn');
      update.download = undefined;
    } catch (error) { update.reason = messageOf(error); }
  }

  async function begin() {
    const now = progress();
    if (now?.status === 'running') return;
    if (text('host-op.json')) throw failure(409, now?.reason ?? '主机上有未完成的操作，请先在电脑上处理。');
    const release = await newest().catch(error => {
      throw failure(409, networkReason('读取更新频道', error, 15_000, new URL(channels[0].origin).host));
    });
    if (!release) throw failure(409, '没有可更新的版本，请刷新页面。');
    click = { op: { id: newHostOpId(), kind: 'upgrade', to: release.version } };
    void run(click, release);
  }

  return {
    /** The version a click would take; null also while the channel cannot be read. */
    async candidate(): Promise<HostUpdateCandidate | null> {
      const release = await newest().catch(() => undefined);
      return release ? { version: release.version, channel: release.channel } : null;
    },
    progress,
    /** Answers once the update has its operation id; a click while one runs joins it. */
    start(): Promise<void> { return starting ??= begin().finally(() => { starting = undefined; }); },
    /** Ends the download under way: the station's exit waits for nothing here. */
    close() { stop.abort(); },
  };
}
