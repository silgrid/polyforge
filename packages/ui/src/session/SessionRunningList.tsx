import { useId, useLayoutEffect, useRef, useState } from 'react';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { elapsed } from './session-running.ts';
import { useNow } from '../kit/session-time.ts';
import type { RunningItem } from './session-running.ts';
import './session-running-detail.css';

const kindLabel = { agent: '子 Agent', bash: '后台命令', monitor: '监视' } as const;

/**
 * Running sub-agents and background work (pi-web's running lists): a sub-agent has the spark icon and violet, a task the
 * terminal icon, its 任务 badge and teal (session-running-detail.css). Each opens its card in the transcript, or — Pi
 * background work with a detail of its own — the detail drawer.
 */
function RunningItems({ items, onOpen, onDetail }: {
  items: RunningItem[]; onOpen: (key: string) => void; onDetail?: (taskId: string) => void;
}) {
  const now = useNow(1_000, items.some(item => item.startedAt !== undefined || item.waiting));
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

/** The session's state above the composer (运行中, 空闲, 待你确认…): the word alone, a live status. */
export function SessionState({ word, tone }: { word: string; tone?: string }) {
  return <span className="session-state" data-tone={tone}><span role="status">{word}</span></span>;
}

type BackgroundProps = {
  items: RunningItem[]; onOpen: (key: string) => void; onDetail?: (taskId: string) => void;
  /** Takes the focus the button or its popover held when the last item ends and both go. */
  onGone: () => void;
};

/**
 * 「后台 N」 beside the state, only while sub-agents or tasks run: it opens their list in a popover over it. A press
 * outside, Esc or a row's press closes it (Esc puts the focus back on the button).
 */
export function SessionBackground(props: BackgroundProps) {
  return props.items.length > 0 ? <BackgroundButton {...props} /> : null;
}

function BackgroundButton({ items, onOpen, onDetail, onGone }: BackgroundProps) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const popupId = useId();
  const gone = useRef(onGone);
  useLayoutEffect(() => { gone.current = onGone; });
  // Unmounted with the last item: a layout cleanup runs while the nodes are still in the page, so it sees where the focus is.
  useLayoutEffect(() => () => {
    const focused = document.activeElement;
    if (focused && (toggle.current?.contains(focused) || popup.current?.contains(focused))) gone.current();
  }, []);
  useLayoutEffect(() => {
    const box = popup.current;
    const anchor = toggle.current;
    const pane = anchor?.closest('.session-view');
    if (!open || !box || !anchor || !pane) return;
    // In the top layer, out of the dock's scrolling: over the button, as wide as the column allows, inside the screen.
    const place = () => {
      const bounds = pane.getBoundingClientRect();
      const button = anchor.getBoundingClientRect();
      const left = Math.max(0, bounds.left) + 8;
      const right = Math.min(window.innerWidth, bounds.right) - 8;
      box.style.maxWidth = `${Math.max(0, Math.min(420, right - left))}px`;
      box.style.bottom = `${window.innerHeight - button.top + 6}px`;
      box.style.maxHeight = `${Math.max(0, Math.min(360, button.top - Math.max(0, bounds.top) - 12))}px`;
      box.style.left = `${Math.max(left, Math.min(button.right - box.offsetWidth, right - box.offsetWidth))}px`;
    };
    box.showPopover();
    place();
    const resize = new ResizeObserver(place);
    resize.observe(pane);
    resize.observe(anchor);
    resize.observe(box);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      resize.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      if (box.matches(':popover-open')) box.hidePopover();
    };
  }, [open]);
  const close = () => setOpen(false);
  return <>
    <button ref={toggle} type="button" className="session-background" aria-label={`后台：${items.length} 个子 Agent 或任务在运行`}
      aria-expanded={open} aria-controls={popupId} popoverTarget={popupId}
      onClick={event => { event.preventDefault(); setOpen(!open); }}>
      后台 {items.length}
    </button>
    <div ref={popup} id={popupId} className="session-running-popover" popover="auto"
      onToggle={event => { if (event.newState === 'closed') close(); }}
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        close();
        toggle.current?.focus();
      }}>
      {/* A row's detail drawer takes the button for its opener, where its Esc puts the focus back (the row goes). */}
      {open && <RunningItems items={items} onDetail={onDetail && (taskId => { close(); toggle.current?.focus(); onDetail(taskId); })}
        onOpen={key => { close(); onOpen(key); }} />}
    </div>
  </>;
}
