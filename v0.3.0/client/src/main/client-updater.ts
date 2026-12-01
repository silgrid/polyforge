import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AutoUpdater } from 'electron';
import { clientUpdateConfig } from './client-update-config.mjs';

type UpdateHost = {
  /** A native notice: the check's outcome, or a failure. */
  notice(message: string): void;
  confirmInstall(version?: string): Promise<boolean>;
  prepareRestart(): Promise<void>;
  installFailed(): void;
  changed(): void;
};
type Phase = 'idle' | 'checking' | 'ready' | 'confirming' | 'installing';

function readFeed(resources: string): string | undefined {
  const path = join(resources, 'client-update.json');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile() || info.size > 4096) throw new Error('Invalid Mac client update configuration.');
  return clientUpdateConfig(JSON.parse(readFileSync(path, 'utf8'))).feedUrl;
}

// The app menu's 「检查更新…」 drives the whole flow; every outcome is a native notice or the install confirmation.
export function createClientUpdater(updater: AutoUpdater, resources: string, supported: boolean, host: UpdateHost) {
  let feed: string | undefined;
  if (supported) {
    try { feed = readFeed(resources); }
    catch { /* Invalid configuration leaves client updates unavailable. */ }
  }

  let phase: Phase = 'idle';
  let version: string | undefined;
  const isPhase = (expected: Phase) => phase === expected;
  function setPhase(next: Phase) {
    phase = next;
    host.changed();
  }
  function failure() {
    if (phase === 'installing') host.installFailed();
    setPhase('idle');
    host.notice('无法完成 Polyforge 更新。请检查网络和安装包签名后重试。');
  }

  async function offerInstall() {
    if (phase !== 'ready') return;
    setPhase('confirming');
    try {
      const accepted = await host.confirmInstall(version);
      if (!isPhase('confirming')) return;
      if (!accepted) {
        setPhase('ready');
        return;
      }
      setPhase('installing');
      await host.prepareRestart();
      if (isPhase('installing')) updater.quitAndInstall();
    } catch { failure(); }
  }

  if (feed) {
    updater.on('update-not-available', () => {
      if (phase !== 'checking') return;
      setPhase('idle');
      host.notice('已是最新版本');
    });
    updater.on('update-downloaded', (_event, _notes, releaseName) => {
      if (phase !== 'checking') return;
      version = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(releaseName) ? releaseName : undefined;
      setPhase('ready');
      void offerInstall();
    });
    updater.on('error', () => { if (phase !== 'idle') failure(); });
  }

  return {
    get available() { return !!feed; },
    get installing() { return phase === 'installing'; },
    get busy() { return phase === 'checking' || phase === 'confirming' || phase === 'installing'; },
    get ready() { return phase === 'ready'; },
    /** Checks once at a time; once an update has downloaded, offers its install again instead. */
    check() {
      if (!feed) {
        host.notice('此版本未配置自动更新');
        return;
      }
      if (phase === 'ready') { void offerInstall(); return; }
      if (phase !== 'idle') return;
      version = undefined;
      setPhase('checking');
      try {
        updater.setFeedURL({ url: feed, serverType: 'json' });
        updater.checkForUpdates();
      } catch { failure(); }
    },
  };
}
