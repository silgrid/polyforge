// The Mac app's 「检查更新…」: reads the live signed mac manifest (<root>/mac/manifest.json, @polyforge/host) of the chosen
// channel and every steadier one (channelsFrom), verifies each with the embedded key and compares the newest with this
// app's release (appRelease) in the release order. A development app reads only the dev channel; other apps skip it.
// Only a newer one is offered: switching to a channel whose newest is older waits for it to catch up. A click on 「更新」
// downloads it and makes it ready while the host works on, has the host stop taking work, then quits; the new app takes
// this one's place on the way out (app-replace.ts). No Squirrel: an ad-hoc signed app cannot update itself that way.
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
  /** The new-version dialog: whether to update now. */
  ask(offer: AppUpdateOffer): Promise<boolean>;
  /** A native notice: up to date, or the check or the update failed. */
  notice(message: string): void;
  /** How far the update is; undefined once it is ready or over. */
  show(view: AppUpdateView | undefined): void;
  /** Makes the new app ready beside this one (prepareApp). */
  prepare(download: AppDownload, signal: AbortSignal, show: AppUpdateHost['show']): Promise<void>;
  /** The host stops taking work; false when the user would not have its steps cut off. */
  pause(): Promise<boolean>;
  /** Drops the app made ready. */
  discard(): Promise<void>;
  /** Quits, the app made ready taking this one's place. */
  quit(): void;
  /** The version this Mac's own host could be updated to, undefined for none: the host updates apart from the app. */
  hostOffer(): Promise<string | undefined>;
  /** The check or the update started or ended (index.ts relabels the menu item). */
  changed(): void;
};

const failed = '无法检查 Polyforge 更新。请检查网络后重试。';

/** An update that failed, in the user's words: this app still runs. */
export const updateFailed = (reason: string) => `${reason}\n现在的版本还能用，也可以到 polyforge.silgrid.ai 重新安装。`;

/**
 * The update check of an app of release `release` (undefined: a package without the local host, which has no release
 * and no check). One check at a time, the update it leads to included. The menu's 「检查更新…」 and Settings → 主机 →「镜像版本」
 * (on this Mac the host image ships inside the app) run it alike; it resolves with its outcome once its dialogs and the update end.
 * `channels` is read at each check: the user's choice may change between two.
 */
export function createAppUpdate(release: string | undefined, host: AppUpdateHost, channels: () => Channel[]) {
  let busy = false;
  /** The update under way, until the new app is ready. */
  let preparing: AbortController | undefined;
  const selected = () => {
    const available = channels();
    return release !== undefined && isDevVersion(release)
      ? available.filter(channel => channel.name === 'dev')
      : available.filter(channel => channel.name !== 'dev');
  };
  async function update({ payload, channel }: { payload: ChannelPayload; channel: Channel }) {
    // A development build's one file is its DMG; elsewhere `file` is a zip.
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
    /** Stops an update that is not ready yet: nothing of it stays. */
    cancel() { preparing?.abort(); },
    /**
     * The check without a dialog, a notice or the menu's relabelling (the background watch, watchAppUpdate): the newer
     * release, null when the channel's is not newer, undefined when it cannot tell (offline, a bad manifest, no release).
     */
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

/**
 * The newest mac app for this Mac among `channels` and the channel it is on. A channel without one (404, another
 * architecture) is passed over; any other failure throws, and so does finding none.
 */
async function newestApp(fetch: ChannelFetch, channels: Channel[]): Promise<{ payload: ChannelPayload; channel: Channel }> {
  const newest = await newestOnChannels(fetch, channels, 'mac/manifest.json', 'mac-app', payload => payload.arch === 'arm64');
  if (!newest) throw new Error('No mac app for this Mac on the channels.');
  return newest;
}

/** How often the background watch looks for a newer app, and again after a failed look. */
export const APP_UPDATE_PERIOD_MS = 6 * 60 * 60 * 1000;
export const APP_UPDATE_RETRY_MS = 30 * 60 * 1000;
const APP_UPDATE_FIRST_MS = 60_000;

type Timers = { setTimeout(run: () => void, ms: number): unknown; clearTimeout(timer: unknown): void };

/**
 * The newer-version mark's app half: one watch in the main process for all host pages, so the channel is
 * read once per period whatever the number of windows. A minute after start, then every 6 hours (30 minutes after a look
 * that could not tell), `peek` looks; each change of the answer — a newer release, or null for none or unknown — goes to
 * `publish` (index.ts sends it to every host page). `set` takes the menu's own check's answer. It only finds: installing
 * stays the menu's 「检查更新…」, which asks first.
 */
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
