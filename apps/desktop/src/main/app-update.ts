// Squirrel cannot update an ad-hoc signed app, hence app-replace.ts.
import { isDevVersion, newerRelease } from '@polyforge/contract';
import type { ChannelPayload } from '@polyforge/contract';
import { channelUrl, newestOnChannels } from '@polyforge/host';
import type { Channel, ChannelFetch } from '@polyforge/host';
import type { AppUpdateCheck } from '../shared/local-workstation-bridge.ts';
import { messageOf } from '@polyforge/kernel';
import type { AppDownload, AppUpdateView } from './app-replace.ts';

export type AppUpdateOffer = { version: string; current: string };

export type AppUpdateHost = {
  fetch: ChannelFetch;
  ask(offer: AppUpdateOffer): Promise<boolean>;
  notice(message: string): void;
  show(view: AppUpdateView | undefined): void;
  prepare(download: AppDownload, signal: AbortSignal, show: AppUpdateHost['show']): Promise<void>;
  pause(): Promise<boolean>;
  discard(): Promise<void>;
  quit(): void;
  hostOffer(): Promise<string | undefined>;
  changed(): void;
};

const failed = '无法检查 Polyforge 更新。请检查网络后重试。';

export const updateFailed = (reason: string) => `${reason}\n现在的版本还能用，也可以到 polyforge.silgrid.ai 重新安装。`;

export function createAppUpdate(release: string | undefined, host: AppUpdateHost, channels: () => Channel[]) {
  let busy = false;
  let preparing: AbortController | undefined;
  const selected = () => {
    const available = channels();
    return release !== undefined && isDevVersion(release)
      ? available.filter(channel => channel.name === 'dev')
      : available.filter(channel => channel.name !== 'dev');
  };
  async function update({ payload, channel }: { payload: ChannelPayload; channel: Channel }) {
    const { file, sha256 } = (payload.dmg ?? payload) as { file: string; sha256: string };
    const { signal } = preparing = new AbortController();
    host.changed();
    try {
      try { await host.prepare({ url: channelUrl(`mac/${file}`, channel), sha256 }, signal, host.show); }
      finally { host.show(undefined); }
      if (await host.pause() && !signal.aborted) host.quit();
      else await host.discard();
    } catch (error) {
      if (!signal.aborted) host.notice(updateFailed(messageOf(error)));
    } finally { preparing = undefined; }
  }
  return {
    get available() { return release !== undefined; },
    get busy() { return busy; },
    get updating() { return preparing !== undefined; },
    cancel() { preparing?.abort(); },
    async peek(): Promise<string | null | undefined> {
      if (release === undefined) return undefined;
      try {
        const { payload } = await newestApp(host.fetch, selected());
        return newerRelease(payload.version, release) ? payload.version : null;
      } catch {
        return undefined;
      }
    },
    async check(): Promise<AppUpdateCheck> {
      if (release === undefined) return { status: 'unavailable' };
      if (busy) return { status: 'busy' };
      busy = true;
      host.changed();
      try {
        const found = await newestApp(host.fetch, selected()).catch(() => undefined);
        if (!found) {
          host.notice(failed);
          return { status: 'failed' };
        }
        const { version } = found.payload;
        if (!newerRelease(version, release)) {
          const hostVersion = await host.hostOffer().catch(() => undefined);
          host.notice(`Mac 应用已是最新版本（${release}）。${hostVersion === undefined ? '' :
            `\n本机主机还可以更新到 ${hostVersion}：在它的页面左下角，或菜单栏图标里点更新。`}`);
          return { status: 'latest', current: release };
        }
        if (await host.ask({ version, current: release })) await update(found);
        return { status: 'offered', current: release, version };
      } finally {
        busy = false;
        host.changed();
      }
    },
  };
}

async function newestApp(fetch: ChannelFetch, channels: Channel[]): Promise<{ payload: ChannelPayload; channel: Channel }> {
  const newest = await newestOnChannels(fetch, channels, 'mac/manifest.json', 'mac-app', payload => payload.arch === 'arm64');
  if (!newest) throw new Error('No mac app for this Mac on the channels.');
  return newest;
}

export const APP_UPDATE_PERIOD_MS = 6 * 60 * 60 * 1000;
export const APP_UPDATE_RETRY_MS = 30 * 60 * 1000;
const APP_UPDATE_FIRST_MS = 60_000;

type Timers = { setTimeout(run: () => void, ms: number): unknown; clearTimeout(timer: unknown): void };

export function watchAppUpdate(peek: () => Promise<string | null | undefined>, publish: (version: string | null) => void,
  timers: Timers = { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: timer => clearTimeout(timer as NodeJS.Timeout) }) {
  let known: string | null = null;
  let stopped = false;
  let timer: unknown;
  const set = (version: string | null) => {
    if (stopped || version === known) return;
    known = version;
    publish(version);
  };
  const schedule = (ms: number) => { timer = timers.setTimeout(() => void look(), ms); };
  async function look() {
    const found = await peek();
    if (stopped) return;
    set(found ?? null);
    schedule(found === undefined ? APP_UPDATE_RETRY_MS : APP_UPDATE_PERIOD_MS);
  }
  schedule(APP_UPDATE_FIRST_MS);
  return {
    get version() { return known; },
    set,
    stop() {
      stopped = true;
      timers.clearTimeout(timer);
    },
  };
}
