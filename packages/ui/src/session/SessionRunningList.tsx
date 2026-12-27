import { useEffect, useRef } from 'react';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { elapsed } from './session-running.ts';
import { useNow } from '../kit/session-time.ts';
import { clockMinute } from '../kit/format.ts';
import { SessionPopover } from './SessionPopover.tsx';
import type { RunningItem } from './session-running.ts';
import './session-running-detail.css';

const kindLabel = { agent: '子 Agent', bash: '后台命令', monitor: '监视', cron: '定时任务' } as const;

/**
 * Running sub-agents and background work (pi-web's running lists): a sub-agent has the spark icon and violet, a task the
 * terminal icon, its 任务 badge and teal (session-running-detail.css), a timer the same with its 定时 badge and when it next runs. Each opens its card in the transcript, or — Pi
 * background work with a detail of its own — the detail drawer.
 */
function RunningItems({ items, reveal, asked, onOpen, onDetail, close, focusToggle }: Omit<BackgroundProps, 'onGone'>
  & { close: () => void; focusToggle: () => void }) {
  useEffect(() => { if (reveal) close(); }, [reveal, close]); // The list would cover the card.
  // So it would a question's card that comes while it is open; a detail over it stays, with the focus it has.
  const known = useRef(asked);
  useEffect(() => {
    if (!asked || asked === known.current) return;
    if (document.activeElement?.closest('.session-running')) focusToggle();
    close();
  }, [asked, close, focusToggle]);
  const now = useNow(1_000, items.some(item => item.startedAt !== undefined || item.waiting));
  return <ul className="session-running" aria-label="运行中的子 Agent 和任务">
    {items.map(item => {
      const detail = item.task && onDetail ? item.task : undefined;
      const action = detail ? '查看详情' : item.target ? '查看卡片' : undefined;
      // A sub-agent waiting on its own background commands: their count, the time since it began to wait.
      const state = item.kind === 'cron' ? '等待中' : item.waiting ? `等待后台任务（${item.waiting.running}）` : '运行中';
      return <li key={item.key} data-kind={item.kind} data-waiting={item.waiting ? '' : undefined}>
        <button type="button" title={`${kindLabel[item.kind]} · ${item.name} · ${state}${action ? `，${action}` : ''}`}
          aria-haspopup={detail ? 'dialog' : undefined} disabled={!action}
          onClick={event => {
            event.currentTarget.focus(); // WebKit's click does not; the detail's close puts the focus back here.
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

/** The session's state above the composer (运行中, 空闲, 待你确认…): the word alone, a live status. */
export function SessionState({ word, tone }: { word: string; tone?: string }) {
  return <span className="session-state" data-tone={tone}><span role="status">{word}</span></span>;
}

type BackgroundProps = {
  items: RunningItem[]; onOpen: (key: string) => void; onDetail?: (taskId: string) => void;
  reveal?: { key: string }; // The card the transcript is asked to show.
  asked?: string; // The latest question above the composer.
  /** Takes the focus the button or its popover held when the last item ends and both go. */
  onGone: () => void;
};

/**
 * 「后台 N」 beside the state, only while sub-agents or tasks run or timers wait: it opens their list over the row, as wide as the message
 * box, or above the card of a question on screen. A press outside, Esc or a card shown in the transcript closes it; a
 * row's detail opens over it and leaves it open.
 */
export function SessionBackground(props: BackgroundProps) {
  return props.items.length > 0 ? <BackgroundButton {...props} /> : null;
}

function BackgroundButton({ items, onGone, ...list }: BackgroundProps) {
  return <SessionPopover label={`后台：${items.length} 个子 Agent 或任务在运行`} buttonClassName="session-background"
    buttonContent={<>后台 {items.length}</>} popoverClassName="session-running-popover session-popover" onGone={onGone}
    wide above=".session-notices:has(> .session-dialog)" under=".session-running-detail">
    {api => <RunningItems items={items} {...list} {...api} />}
  </SessionPopover>;
}
