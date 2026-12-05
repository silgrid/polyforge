// The Mac app's 「检查更新…」: reads the channel's live signed mac manifest (<root>/mac/manifest.json, channel.ts),
// verifies it with the embedded key and compares its version with this app's release (appRelease). A newer app is
// offered the way the home page installs it: install-mac.sh (in Terminal, or its command copied), or the home page.
// install-mac.sh checks the same signed manifest, downloads, verifies, quits this app and replaces it. No Squirrel:
// an ad-hoc signed app cannot update itself that way.
import { compareVersions } from '@polyforge/shared';
import { CHANNEL, fetchEnvelope } from './channel.ts';
import type { Channel, ChannelFetch } from './channel.ts';
import type { AppUpdateCheck } from '../shared/local-workstation-bridge.ts';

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
  /** The check started or ended (index.ts relabels the menu item). */
  changed(): void;
};

const failed = '无法检查 Polyforge 更新。请检查网络后重试。';

const shellWord = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** The home page's one-line install, for an app in `appDir` (install-mac.sh installs into /Applications by default). */
export function installCommand(appDir: string, channel: Pick<Channel, 'home'> = CHANNEL): string {
  const where = appDir === '/Applications' ? '' : `PF_APP_DIR=${shellWord(appDir)} `;
  return `curl -fsSL ${channel.home}/install-mac.sh | ${where}sh`;
}

/** A .command file for Terminal: runs `command`, then keeps the window until Return so its output can be read. */
export function installScript(command: string): string {
  return `#!/bin/sh\n# Polyforge 新版本安装\n${command}\nstatus=$?\nprintf '\\n按回车键关闭窗口。'\nread -r _\nexit $status\n`;
}

/**
 * The update check of an app of release `release` (undefined: a package without the local host, which has no release
 * and no check) installed in `appDir`. One check at a time. The menu's 「检查更新…」 and Settings → 主机 →「镜像版本」
 * (on this Mac the host image ships inside the app) run it alike; it resolves with its outcome once its dialogs end.
 */
export function createAppUpdate(release: string | undefined, appDir: string, host: AppUpdateHost, channel: Channel = CHANNEL) {
  let busy = false;
  return {
    get available() { return release !== undefined; },
    get busy() { return busy; },
    async check(): Promise<AppUpdateCheck> {
      if (release === undefined) return { status: 'unavailable' };
      if (busy) return { status: 'busy' };
      busy = true;
      host.changed();
      let offer: AppUpdateOffer | undefined;
      try {
        const payload = await fetchEnvelope(host.fetch, 'mac/manifest.json', { kind: 'mac-app' }, channel);
        if (!payload || payload.arch !== 'arm64') throw new Error('No mac app for this Mac on the channel.');
        if (compareVersions(payload.version, release) <= 0) {
          host.notice(`已是最新版本（${release}）`);
          return { status: 'latest', current: release };
        }
        offer = { version: payload.version, current: release, home: channel.home, command: installCommand(appDir, channel) };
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
