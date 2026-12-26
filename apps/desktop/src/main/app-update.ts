// The Mac app's 「检查更新…」: reads the live signed mac manifest (<root>/mac/manifest.json, @polyforge/host) of the chosen
// channel and every steadier one (channelsFrom), verifies each with the embedded key and compares the newest with this
// app's release (appRelease) in the release order. A development app reads only the dev channel; other apps skip it.
// Only a newer one is offered: switching to a channel whose newest is older waits for it to catch up. A newer app is
// offered the way the home page installs it: install-mac.sh (in Terminal, or its command copied), or the home page.
// install-mac.sh checks the same signed manifest, downloads, verifies, quits this app and replaces it. No Squirrel:
// an ad-hoc signed app cannot update itself that way.
import { isDevVersion, newerRelease } from '@polyforge/contract';
import type { ChannelPayload } from '@polyforge/contract';
import { newestOnChannels } from '@polyforge/host';
import type { Channel, ChannelFetch } from '@polyforge/host';
import type { AppUpdateCheck } from '../shared/local-workstation-bridge.ts';
import { shellQuote } from '../shared/workstation-install.ts';

export type AppUpdateOffer = { version: string; current: string; home: string; command: string };
export type AppUpdateChoice = 'install' | 'copy' | 'home' | 'later';

export type AppUpdateHost = {
  fetch: ChannelFetch;
  /** The new-version dialog; resolves with the user's choice. */
  ask(offer: AppUpdateOffer): Promise<AppUpdateChoice>;
  /** A native notice: up to date, or the check failed. */
  notice(message: string): void;
  copy(text: string): void;
  openExternal(url: string): void;
  /** Runs `script` (installScript) in Terminal. */
  runInstall(script: string): Promise<void>;
  /** The version this Mac's own host could be updated to, undefined for none: the host updates apart from the app. */
  hostOffer(): Promise<string | undefined>;
  /** The check started or ended (index.ts relabels the menu item). */
  changed(): void;
};

const failed = '无法检查 Polyforge 更新。请检查网络后重试。';

/**
 * The home page's one-line install of `channel`'s app, for an app in `appDir` (it installs into /Applications by
 * default). The site serves install-mac-<channel>.sh per channel; its install-mac.sh follows whichever channel the page
 * currently leads with, so the app always names its channel.
 */
export function installCommand(appDir: string, channel: Pick<Channel, 'home' | 'name'>): string {
  const where = appDir === '/Applications' ? '' : `PF_APP_DIR=${shellQuote(appDir)} `;
  return `curl -fsSL ${channel.home}/install-mac-${channel.name}.sh | ${where}sh`;
}

/** A .command file for Terminal: runs `command`, then keeps the window until Return so its output can be read. */
export function installScript(command: string): string {
  return `#!/bin/sh\n# Polyforge 新版本安装\n${command}\nstatus=$?\nprintf '\\n按回车键关闭窗口。'\nread -r _\nexit $status\n`;
}

/**
 * The update check of an app of release `release` (undefined: a package without the local host, which has no release
 * and no check) installed in `appDir`. One check at a time. The menu's 「检查更新…」 and Settings → 主机 →「镜像版本」
 * (on this Mac the host image ships inside the app) run it alike; it resolves with its outcome once its dialogs end.
 * `channels` is read at each check: the user's choice may change between two.
 */
export function createAppUpdate(release: string | undefined, appDir: string, host: AppUpdateHost, channels: () => Channel[]) {
  let busy = false;
  const selected = () => {
    const available = channels();
    return release !== undefined && isDevVersion(release)
      ? available.filter(channel => channel.name === 'dev')
      : available.filter(channel => channel.name !== 'dev');
  };
  return {
    get available() { return release !== undefined; },
    get busy() { return busy; },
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
      let offer: AppUpdateOffer | undefined;
      try {
        const { payload, channel: from } = await newestApp(host.fetch, selected());
        if (!newerRelease(payload.version, release)) {
          const hostVersion = await host.hostOffer().catch(() => undefined);
          host.notice(`Mac 应用已是最新版本（${release}）。${hostVersion === undefined ? '' :
            `\n本机主机还可以更新到 ${hostVersion}：在它的页面左下角，或菜单栏图标里点更新。`}`);
          return { status: 'latest', current: release };
        }
        offer = { version: payload.version, current: release, home: from.home, command: installCommand(appDir, from) };
      } catch {
        host.notice(failed);
        return { status: 'failed' };
      } finally {
        if (!offer) {
          busy = false;
          host.changed();
        }
      }
      try {
        const choice = await host.ask(offer);
        if (choice === 'install') await host.runInstall(installScript(offer.command));
        else if (choice === 'copy') host.copy(offer.command);
        else if (choice === 'home') host.openExternal(offer.home);
      } catch {
        host.notice('无法打开终端运行安装命令。可以在主页复制安装命令自己运行。');
      } finally {
        busy = false;
        host.changed();
      }
      return { status: 'offered', current: release, version: offer.version };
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
 * stays the menu's 「检查更新…」 (install-mac.sh in Terminal); the app never replaces itself.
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
