import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { NativeHostUpdateCard, type PreparedNativeUpgrade } from '../src/renderer/NativeHostUpdateCard.tsx';
import '../src/renderer/style.css';

const longVersion = '0.12345678901234567890123456789012345678901234567890.0-rc.5-local.20261211T0930';
const variants = {
  release: { version: '0.121.0', source: { type: 'channel', hasReleaseNotes: true } },
  rc: { version: '0.3.0-rc.5', source: { type: 'channel', channel: 'rc' } },
  dev: { version: longVersion, source: { type: 'dev' } },
} as const satisfies Record<string, PreparedNativeUpgrade>;
const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get('theme') === 'dark' ? 'dark' : 'light';
const variant = params.get('candidate');
const prepared = variant === 'dev' || variant === 'rc' ? variants[variant] : variants.release;
let settle: ((accept: boolean) => void) | undefined;

function Fixture() {
  const [candidate, setCandidate] = useState<PreparedNativeUpgrade | null>(params.has('show') ? prepared : null);
  const [updates, setUpdates] = useState(0);
  const [outside, setOutside] = useState(0);
  return <>
    <main style={{ padding: 12, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
      <button type="button" onClick={() => setCandidate(prepared)}>显示</button>
      <button type="button" onClick={() => setOutside(value => value + 1)}>卡片外</button>
      <output aria-label="卡片外操作次数">{outside}</output>
      <output aria-label="升级调用次数">{updates}</output>
    </main>
    <NativeHostUpdateCard candidate={candidate} onLater={() => setCandidate(null)} onUpgrade={async () => {
      setUpdates(value => value + 1);
      await new Promise<void>((resolve, reject) => {
        settle = accept => accept ? resolve() : reject(new Error('fixture refusal'));
      });
      setCandidate(null);
    }} />
    <button type="button" onClick={() => settle?.(false)} hidden>模拟拒绝</button>
    <button type="button" onClick={() => settle?.(true)} hidden>模拟接受</button>
  </>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><Fixture /></StrictMode>);
