import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AutoUpdater } from 'electron';
import { clientUpdateConfig } from './client-update-config.mjs';
import type { ClientUpdatePhase, ClientUpdateSnapshot } from '../shared/client-app-bridge.ts';

type Notice = (message: string) => void;
type UpdateHost = {
  notice: Notice;
  confirmInstall(version?: string): Promise<boolean>;
  prepareRestart(): Promise<void>;
  installFailed(): void;
  changed(): void;
};

function readFeed(resources: string): string | undefined {
  const path = join(resources, 'client-update.json');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile() || info.size > 4096) throw new Error('Invalid Mac client update configuration.');
  return clientUpdateConfig(JSON.parse(readFileSync(path, 'utf8'))).feedUrl;
}

export function createClientUpdater(updater: AutoUpdater, resources: string, supported: boolean, host: UpdateHost) {
  let feed: string | undefined;
  if (supported) {
    try { feed = readFeed(resources); }
    catch { /* Invalid configuration leaves client updates unavailable. */ }
  }

  type Phase = ClientUpdatePhase;
  let phase: Phase = 'idle';
  let version: string | undefined;
  let result: ClientUpdateSnapshot['result'];
  // A check started from the workstation page reports in the page instead of native dialogs.
  let quiet = false;
  const isPhase = (expected: Phase) => phase === expected;
  function setPhase(next: Phase) {
    phase = next;
    host.changed();
  }
  function failure(notify: boolean) {
    if (phase === 'installing') host.installFailed();
    result = 'failed';
    setPhase('idle');
    if (notify) host.notice('无法完成客户端更新。请检查网络和安装包签名后重试。');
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
    } catch { failure(true); }
  }

  if (feed) {
    updater.on('update-not-available', () => {
      if (phase !== 'checking') return;
      result = 'current';
      setPhase('idle');
      if (!quiet) host.notice('当前客户端已是最新版本。');
    });
    updater.on('update-downloaded', (_event, _notes, releaseName) => {
      if (phase !== 'checking') return;
      version = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(releaseName) ? releaseName : undefined;
      result = undefined;
      setPhase('ready');
      if (!quiet) void offerInstall();
    });
    updater.on('error', () => { if (phase !== 'idle') failure(!quiet || phase !== 'checking'); });
  }

  return {
    get available() { return !!feed; },
    get installing() { return phase === 'installing'; },
    get busy() { return phase === 'checking' || phase === 'confirming' || phase === 'installing'; },
    get ready() { return phase === 'ready'; },
    get snapshot(): ClientUpdateSnapshot {
      const downloaded = phase === 'ready' || phase === 'confirming' || phase === 'installing';
      return { available: !!feed, phase, ...(downloaded && version ? { latest: version } : {}), ...(result ? { result } : {}) };
    },
    /** A quiet check leaves a downloaded update waiting for install() and reports through snapshot. */
    check(options: { quiet?: boolean } = {}) {
      if (!feed) return;
      if (phase === 'ready') { if (!options.quiet) void offerInstall(); return; }
      if (phase !== 'idle') return;
      quiet = options.quiet === true;
      result = version = undefined;
      setPhase('checking');
      try {
        updater.setFeedURL({ url: feed, serverType: 'json' });
        updater.checkForUpdates();
      } catch { failure(!quiet); }
    },
    install() { void offerInstall(); },
  };
}
