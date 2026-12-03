// A host still on the old update channel (GET /api/host/update's `channel.legacy`, workstation/service/host-update.ts):
// its in-app updates end there, so the page says once per page session how to move it to the new channel — a new Mac
// app (this Mac's host), or the new installer package's --upgrade (a Linux host). Transition code: delete with the
// service's `channel` field (the old server's retirement, its three conditions in host-update.ts legacyOrigin).
import { useEffect, useState } from 'react';
import { homePageUrl } from '../shared/client-app-bridge.ts';
import { installerDownload } from '../shared/workstation-install.ts';
import { clientApp, usableInstaller } from './client-workstations.ts';
import { copyText } from './clipboard.ts';
import { fetchWithLogin } from './host-login.ts';
import { Button } from './ui/index.ts';
import './legacy-channel.css';

const dismissedKey = 'polyforge.legacyChannelDismissed';

export type LegacyChannel = { platform: 'mac' | 'linux'; command: string };

const text = {
  mac: '这台主机还在用旧的更新频道，之后的版本不再从那里发布。安装新版 Polyforge 应用即可迁移，数据保留。',
  linux: '这台主机还在用旧的更新频道，之后的版本不再从那里发布。在服务器上从主页下载新的主机安装包并解压，在安装包目录里运行下面的命令即可迁移，数据和密钥保留。',
  linuxWithInstaller: '这台主机还在用旧的更新频道，之后的版本不再从那里发布。在服务器上运行下面的命令即可迁移（下载并核对新的主机安装包，再升级），数据和密钥保留。',
};

/** The host's `channel.legacy`, field by field; undefined for anything else (the new channel, an older host). */
export function legacyChannelOf(value: unknown): LegacyChannel | undefined {
  const legacy = (value as { channel?: { legacy?: Record<string, unknown> } } | null)?.channel?.legacy;
  if (!legacy || typeof legacy !== 'object') return;
  const { platform, command, home } = legacy;
  if ((platform !== 'mac' && platform !== 'linux') || typeof command !== 'string' || !command || command.length > 1000 ||
      /[\r\n]/.test(command) || typeof home !== 'string' || !home.startsWith('https://')) return;
  return { platform, command };
}

function dismissed() {
  try { return sessionStorage.getItem(dismissedKey) === '1'; } catch { return false; }
}

/** Mount once per signed-in host page (App.tsx keys it by the connection). */
export function LegacyChannelBanner() {
  const [legacy, setLegacy] = useState<LegacyChannel>();
  const [download, setDownload] = useState<string>();
  const [hidden, setHidden] = useState(dismissed);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (hidden) return;
    let active = true;
    void (async () => {
      // The query names this read (the route ignores it), apart from the version popover's reads of the same route.
      const response = await fetchWithLogin('/api/host/update?for=channel', { credentials: 'same-origin', redirect: 'error', cache: 'no-store', timeoutMs: 10_000 });
      const found = response.ok ? legacyChannelOf(await response.json().catch(() => undefined)) : undefined;
      if (!active || !found) return;
      setLegacy(found);
      // A Linux host in the Mac app: the app's own installer (signed manifest, sha256) gives the download step too.
      const source = found.platform === 'linux' ? clientApp()?.workstations?.installerSource : undefined;
      const installer = typeof source === 'function' ? usableInstaller(await source().catch(() => null)) : null;
      if (active && installer) setDownload(installerDownload(installer));
    })().catch(() => {});
    return () => { active = false; };
  }, [hidden]);

  if (!legacy || hidden) return null;
  const command = download ? `${download} && ${legacy.command}` : legacy.command;
  const sentence = legacy.platform === 'mac' ? text.mac : download ? text.linuxWithInstaller : text.linux;
  return <section className="legacy-channel" aria-label="迁移到新的更新频道">
    <p>{sentence}</p>
    <code className="legacy-channel-command" role="code">{command}</code>
    <div className="legacy-channel-actions">
      <a href={homePageUrl} target="_blank" rel="noopener noreferrer">打开主页</a>
      <Button size="small" onClick={() => { setHidden(true); try { sessionStorage.setItem(dismissedKey, '1'); } catch { /* private mode */ } }}>
        稍后</Button>
      <Button size="small" kind="primary" onClick={() => void copyText(command).then(() => setCopied(true), () => {})}>
        {copied ? '已复制' : '复制命令'}</Button>
    </div>
  </section>;
}
