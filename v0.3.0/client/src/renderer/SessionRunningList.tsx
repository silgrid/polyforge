import { useEffect, useState } from 'react';
import { SessionIcon } from './SessionIcon.tsx';
import { elapsed } from './session-running.ts';
import type { RunningItem } from './session-running.ts';

const kindLabel = { agent: '子 Agent', bash: '后台命令', monitor: '监视' } as const;

/**
 * Running sub-agents and background work, above the composer (pi-web's running lists; the design tells kinds apart by
 * icon — spark for a sub-agent, terminal for a task — not by colour). Each opens its card in the transcript. Nothing
 * renders while none runs.
 */
export function SessionRunningList({ items, onOpen }: { items: RunningItem[]; onOpen: (key: string) => void }) {
  const [now, setNow] = useState(() => Date.now());
  const ticking = items.some(item => item.startedAt !== undefined);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [ticking]);
  if (!items.length) return null;
  return <ul className="session-running" aria-label="运行中的子 Agent 和任务">
    {items.map(item => <li key={item.key} data-kind={item.kind}>
      <button type="button" title={`${kindLabel[item.kind]} · ${item.name} · 运行中${item.target ? '，查看卡片' : ''}`}
        disabled={!item.target} onClick={() => item.target && onOpen(item.target)}>
        <SessionIcon name={item.kind === 'agent' ? 'spark' : 'terminal'} />
        {item.kind !== 'agent' && <span className="session-running-kind">任务</span>}
        <span className="session-running-name">{item.name}</span>
        <span className="session-running-state">运行中</span>
        <span className="session-running-time">{elapsed(item.startedAt, now)}</span>
      </button>
    </li>)}
  </ul>;
}
