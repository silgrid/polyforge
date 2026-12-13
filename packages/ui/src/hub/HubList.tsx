import type { Bridge } from '@polyforge/contract';
import { useState } from 'react';

export function HubList({ bridge, hubs }: { bridge: Pick<Bridge, 'shell'>; hubs: { name: string; server: string }[] }) {
  const [failure, report] = useState('');
  return <nav aria-label="AIHub 列表">
    {hubs.map(hub => <button key={hub.name} onClick={async () => {
      report('');
      try { await bridge.shell.open(hub.server); } catch { report('打开失败，请重试。'); }
    }}>{hub.name} <small>{hub.server}</small></button>)}
    {failure && <p role="alert">{failure}</p>}
  </nav>;
}
