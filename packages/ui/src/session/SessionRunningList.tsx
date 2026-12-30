import { useEffect, useRef } from 'react';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { elapsed } from './session-running.ts';
import { useNow } from '../kit/session-time.ts';
import { clockMinute } from '../kit/format.ts';
import { SessionPopover } from './SessionPopover.tsx';
import type { RunningItem } from './session-running.ts';
import { StartedItem } from './StartedSessions.tsx';
import type { StartedWork } from './StartedSessions.tsx';
import type { Session } from '@polyforge/contract';
import './session-running-detail.css';

export const kindLabel = { agent: '子 Agent', bash: '后台命令', monitor: '监视', cron: '定时任务' } as const;

function RunningItems({ items, started, reveal, asked, onOpen, onOpenSession, onStopSession, onDetail, close, focusToggle }: Omit<BackgroundProps, 'onGone'>
  & { close: () => void; focusToggle: () => void }) {
  useEffect(() => { if (reveal) close(); }, [reveal, close]);
  const known = useRef(asked);
  useEffect(() => {
    if (!asked || asked === known.current) return;
    if (document.activeElement?.closest('.session-running')) focusToggle();
    close();
  }, [asked, close, focusToggle]);
  const now = useNow(1_000, items.some(item => item.startedAt !== undefined || item.waiting) || started.some(({ since }) => since !== undefined));
  return <ul className="session-running" aria-label="运行中的子 Agent 和任务，以及派出的会话">
    {started.map(work => <StartedItem key={work.row.id} {...work} now={now} onOpen={() => { close(); onOpenSession?.(work.row); }} onStop={() => onStopSession(work.row)} />)}
    {items.map(item => {
      const detail = item.task && onDetail ? item.task : undefined;
      const action = detail ? '查看详情' : item.target ? '查看卡片' : undefined;
      const state = item.kind === 'cron' ? '等待中' : item.waiting ? `等待后台任务（${item.waiting.running}）` : '运行中';
      return <li key={item.key} data-kind={item.kind} data-waiting={item.waiting ? '' : undefined}>
        <button type="button" title={`${kindLabel[item.kind]} · ${item.name} · ${state}${action ? `，${action}` : ''}`}
          aria-haspopup={detail ? 'dialog' : undefined} disabled={!action}
          onClick={event => {
            event.currentTarget.focus(); // WebKit's click does not focus a button.
            if (detail) onDetail?.(detail); else if (item.target) onOpen(item.target);
          }}>
          <SessionIcon name={item.kind === 'agent' ? 'spark' : 'terminal'} />
          {item.kind !== 'agent' && <span className="session-running-kind">{item.kind === 'cron' ? '定时' : '任务'}</span>}
          <span className="session-running-name">{item.name}</span>
          <span className="session-running-state">{item.waiting ? <><span aria-hidden="true">· </span>{state}</> : state}</span>
          <span className="session-running-time">{item.nextAt ? `下次 ${clockMinute(item.nextAt, now)}` : elapsed(item.waiting?.since ?? item.startedAt, now)}</span>
        </button>
      </li>;
    })}
  </ul>;
}

export function SessionState({ word }: { word: string }) {
  return <span className="session-state session-sr-only"><span role="status">{word}</span></span>;
}

type BackgroundProps = {
  items: RunningItem[]; started: StartedWork[]; onOpenSession?: (row: Session) => void; onStopSession: (row: Session) => Promise<unknown>; onOpen: (key: string) => void; onDetail?: (taskId: string) => void;
  reveal?: { key: string };
  asked?: string;
  onGone: () => void;
};

export function SessionBackground(props: BackgroundProps) {
  return props.items.length + props.started.length > 0 ? <BackgroundButton {...props} /> : null;
}

export const dockPopover = { buttonClassName: 'session-background', popoverClassName: 'session-running-popover session-popover',
  wide: true, above: '.session-notices:has(> .session-dialog)' };

function BackgroundButton({ items, onGone, ...list }: BackgroundProps) {
  const count = items.length + list.started.length;
  const awaiting = list.started.filter(({ activity }) => activity === 'awaiting').length;
  const asks = awaiting ? `${awaiting} 个待确认` : '';
  return <SessionPopover {...dockPopover} label={`后台：${count} 个子 Agent、任务或派出的会话在运行${asks && `，${asks}`}`}
    buttonContent={`后台 ${count}${asks && ` · ${asks}`}`} onGone={onGone} under=".session-running-detail">
    {api => <RunningItems items={items} {...list} {...api} />}
  </SessionPopover>;
}
