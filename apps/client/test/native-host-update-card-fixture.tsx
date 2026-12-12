import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { NativeHostUpdateCard } from '../src/renderer/NativeHostUpdateCard.tsx';
import type { NativePrepared, NativeProgress } from '../src/shared/native-remote.ts';
import '../src/renderer/style.css';

const prepared: NativePrepared = { version: '0.3.0-rc.6', source: { type: 'channel', channel: 'rc' } };
const verifying: NativeProgress = { status: 'running', events: [{ step: 'verify', ev: 'wait', detail: 'stable-ms-remaining=2500' }] };

function Fixture() {
  const [candidate, setCandidate] = useState<NativePrepared | null>(prepared);
  const [progress, setProgress] = useState<NativeProgress | null>(null);
  const [updates, setUpdates] = useState(0);
  return <>
    <output aria-label="升级调用次数">{updates}</output>
    <NativeHostUpdateCard candidate={candidate} progress={progress} onLater={() => { setCandidate(null); setProgress(null); }}
      onUpgrade={async () => { setUpdates(value => value + 1); setProgress(verifying); }} />
  </>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><Fixture /></StrictMode>);
