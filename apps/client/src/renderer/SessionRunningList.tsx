import { SessionIcon } from './SessionIcon.tsx';
import { elapsed } from './session-running.ts';
import { useNow } from './session-time.ts';
import type { RunningItem } from './session-running.ts';
import './session-running-detail.css';

const kindLabel = { agent: '子 Agent', bash: '后台命令', monitor: '监视' } as const;

/**
 * Running sub-agents and background work, above the composer (pi-web's running lists): a sub-agent has the spark icon
 * and violet, a task the terminal icon, its 任务 badge and teal (session-running-detail.css). Each opens its card in
 * the transcript, or — Pi background work with a detail of its own — the detail drawer. Nothing renders while none runs.
 */
export function SessionRunningList({ items, onOpen, onDetail }: {
  items: RunningItem[]; onOpen: (key: string) => void; onDetail?: (taskId: string) => void;
}) {
  const now = useNow(1_000, items.some(item => item.startedAt !== undefined || item.waiting));
  if (!items.length) return null;
  return <ul className="session-running" aria-label="运行中的子 Agent 和任务">
    {items.map(item => {
      const detail = item.task && onDetail ? item.task : undefined;
      const action = detail ? '查看详情' : item.target ? '查看卡片' : undefined;
      // A sub-agent waiting on its own background commands: their count, the time since it began to wait.
      const state = item.waiting ? `等待后台任务（${item.waiting.running}）` : '运行中';
      return <li key={item.key} data-kind={item.kind} data-waiting={item.waiting ? '' : undefined}>
        <button type="button" title={`${kindLabel[item.kind]} · ${item.name} · ${state}${action ? `，${action}` : ''}`}
          aria-haspopup={detail ? 'dialog' : undefined} disabled={!action}
          onClick={() => detail ? onDetail?.(detail) : item.target && onOpen(item.target)}>
          <SessionIcon name={item.kind === 'agent' ? 'spark' : 'terminal'} />
          {item.kind !== 'agent' && <span className="session-running-kind">任务</span>}
          <span className="session-running-name">{item.name}</span>
          <span className="session-running-state">{item.waiting ? <><span aria-hidden="true">· </span>{state}</> : state}</span>
          <span className="session-running-time">{elapsed(item.waiting?.since ?? item.startedAt, now)}</span>
        </button>
      </li>;
    })}
  </ul>;
}
