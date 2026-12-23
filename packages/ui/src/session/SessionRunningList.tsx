import { SessionIcon } from '../kit/SessionIcon.tsx';
import { elapsed } from './session-running.ts';
import { useNow } from '../kit/session-time.ts';
import { SessionPopover } from './SessionPopover.tsx';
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
  return <SessionPopover label={`后台：${items.length} 个子 Agent 或任务在运行`} buttonClassName="session-background"
    buttonContent={<>后台 {items.length}</>} popoverClassName="session-running-popover session-popover" onGone={onGone}>
    {/* A row's detail drawer takes the button for its opener, where its Esc puts the focus back (the row goes). */}
    {({ close, focusToggle }) => <RunningItems items={items}
      onDetail={onDetail && (taskId => { close(); focusToggle(); onDetail(taskId); })}
      onOpen={key => { close(); onOpen(key); }} />}
  </SessionPopover>;
}
