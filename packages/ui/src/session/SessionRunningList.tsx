import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Session } from '@polyforge/contract';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { elapsed } from './session-running.ts';
import { useNow } from '../kit/session-time.ts';
import { clockMinute } from '../kit/format.ts';
import { HarnessMark } from './HarnessIcon.tsx';
import { SessionPopover } from './SessionPopover.tsx';
import type { RunningItem } from './session-running.ts';
import type { OpenedRun } from './session-panel-props.ts';
import { atWork } from './started-session.ts';
import { StartedItem } from './StartedSessions.tsx';
import type { StartedWork } from './StartedSessions.tsx';
import './session-running-detail.css';

export const kindLabel = { agent: '子 agent', bash: '后台命令', monitor: '监视', cron: '定时任务' } as const;

const doneShown = 10;

function RunningItems({ harness, items, runs, started, reveal, asked, onOpen, onStarted, onDetail, close, focusToggle }: Omit<BackgroundProps, 'onGone'>
  & { close: () => void; focusToggle: () => void }) {
  useEffect(() => { if (reveal) close(); }, [reveal, close]);
  const known = useRef(asked);
  useEffect(() => {
    if (!asked || asked === known.current) return;
    if (document.activeElement?.closest('.session-running-popover')) focusToggle();
    close();
  }, [asked, close, focusToggle]);
  const now = useNow(1_000, items.some(item => item.startedAt !== undefined || item.waiting) || started.some(work => atWork(work) && work.since !== undefined));
  const [all, setAll] = useState(false);
  const running = started.filter(atWork), done = started.filter(work => !atWork(work)).sort((a, b) => b.row.lastMessageAt! - a.row.lastMessageAt!);
  const shown = all ? done : done.slice(0, doneShown);
  const line = (work: StartedWork) => <StartedItem key={work.row.id} {...work} now={now} onOpen={() => onStarted(work.row.id)} />;
  return <>{runs.length + running.length + items.length > 0 && <><h4 className="session-running-part">在跑</h4><ul className="session-running" aria-label="运行中的子 agent 和任务">
    {runs.map(({ key, title, state, open }) => <li key={key} className="session-running-started">
      <button type="button" title={title} onClick={() => { close(); open(); }}><SessionIcon name="flow" />
        <span className="session-running-name">{title}</span><span className="session-running-state">{state}</span></button></li>)}
    {running.map(line)}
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
          {item.kind === 'agent' ? <HarnessMark harness={harness} /> : <SessionIcon name="terminal" />}
          {item.kind !== 'agent' && <span className="session-running-kind">{item.kind === 'cron' ? '定时' : '任务'}</span>}
          <span className="session-running-name">{item.name}</span>
          <span className="session-running-state">{item.waiting ? <><span aria-hidden="true">· </span>{state}</> : state}</span>
          <span className="session-running-time">{item.nextAt ? `下次 ${clockMinute(item.nextAt, now)}` : elapsed(item.waiting?.since ?? item.startedAt, now)}</span>
        </button>
      </li>;
    })}
  </ul></>}
  {done.length > 0 && <><h4 className="session-running-part">做完的 {done.length}</h4><ul className="session-running" aria-label="做完的子 agent">{shown.map(line)}</ul></>}
  {shown.length < done.length && <button type="button" className="session-link session-running-more" onClick={({ currentTarget }) => {
    const list = currentTarget.previousElementSibling!;
    flushSync(() => setAll(true));
    list.children[doneShown]!.querySelector('button')!.focus();
  }}>再看 {done.length - shown.length} 个</button>}</>;
}

export function SessionState({ word }: { word: string }) {
  return <span className="session-state session-sr-only"><span role="status">{word}</span></span>;
}

type BackgroundProps = {
  harness: Session['harness']; items: RunningItem[]; runs: OpenedRun[]; started: StartedWork[]; onStarted: (id: string) => void; onOpen: (key: string) => void; onDetail?: (taskId: string) => void;
  reveal?: { key: string };
  asked?: string;
  onGone: () => void;
};

export function SessionBackground(props: BackgroundProps) {
  return props.items.length + props.runs.length + props.started.length > 0 ? <BackgroundButton {...props} /> : null;
}

export const dockPopover = { buttonClassName: 'session-background', popoverClassName: 'session-running-popover session-popover',
  wide: true, above: '.session-notices:has(> .session-dialog)' };

function BackgroundButton({ items, onGone, ...list }: BackgroundProps) {
  const count = items.length + list.runs.length + list.started.filter(atWork).length;
  const awaiting = list.started.filter(({ state }) => state === 'awaiting').length;
  const asks = awaiting ? `${awaiting} 个待确认` : '';
  return <SessionPopover {...dockPopover} label={count ? `后台：${count} 个子 agent、任务或工作流在运行${asks && `，${asks}`}` : `子 agent：${list.started.length} 个，都做完了`}
    buttonContent={count ? `后台 ${count}${asks && ` · ${asks}`}` : `子 agent ${list.started.length}`} onGone={onGone} under=".session-running-detail">
    {api => <RunningItems items={items} {...list} {...api} />}
  </SessionPopover>;
}
