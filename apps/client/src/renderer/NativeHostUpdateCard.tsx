import { useRef, useState } from 'react';
import { releasesUrl } from '../shared/client-app-bridge.ts';
import './native-host-update-card.css';

// Only a caller with a verified, prepared candidate for the active host may supply this presentation data.
export type PreparedNativeUpgrade = Readonly<{
  version: string;
  source: Readonly<{ type: 'dev' } | { type: 'channel'; channel?: 'rc' | 'release'; hasReleaseNotes?: boolean }>;
}>;

type Props = { candidate: PreparedNativeUpgrade | null; onUpgrade: () => Promise<void>; onLater: () => void };

export function NativeHostUpdateCard({ candidate, onUpgrade, onLater }: Props) {
  const inFlight = useRef(false);
  const [state, setState] = useState<'idle' | 'pending' | 'failed'>('idle');
  if (!candidate) return null;
  const { version, source } = candidate;
  const sourceLabel = source.type === 'dev' ? '本地构建' : source.channel && `${source.channel} 频道`;
  const pending = state === 'pending';

  async function upgrade() {
    if (inFlight.current) return;
    inFlight.current = true;
    setState('pending');
    try {
      await onUpgrade();
      setState('idle');
    } catch {
      setState('failed');
    } finally {
      inFlight.current = false;
    }
  }

  return <section className="native-host-update-card" aria-label="原生主机：发现新版本">
    <h2>发现新版本</h2>
    <p className="native-host-update-summary">版本 {version} 已可更新，重启后生效。</p>
    {sourceLabel && <p className="native-host-update-source">来源：{sourceLabel}</p>}
    {source.type === 'channel' && source.hasReleaseNotes &&
      <a className="native-host-update-notes" href={releasesUrl} target="_blank" rel="noopener noreferrer">查看更新日志</a>}
    <p className="native-host-update-status" role="status">{pending ? '正在请求升级…' :
      state === 'failed' ? '未能确认启动升级，请先查看主机状态。' : ''}</p>
    <div className="native-host-update-actions">
      <button type="button" className="native-host-update-later" disabled={pending} onClick={onLater}>稍后</button>
      <button type="button" className="native-host-update-primary" aria-disabled={pending} onClick={upgrade}>更新并重启</button>
    </div>
  </section>;
}
