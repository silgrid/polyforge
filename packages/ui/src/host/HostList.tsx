import type { Bridge } from '@polyforge/contract';
import { useState } from 'react';

export function HostList({ bridge, hosts }: { bridge: Pick<Bridge, 'shell'>; hosts: { name: string; origin: string }[] }) {
  const [failure, report] = useState('');
  return <nav aria-label="主机列表">
    {hosts.map(host => <button key={host.origin} onClick={async () => {
      report('');
      try { await bridge.shell.open(host.origin); } catch { report('连接失败，请重试。'); }
    }}>{host.name} <small>{host.origin}</small></button>)}
    {failure && <p role="alert">{failure}</p>}
  </nav>;
}
