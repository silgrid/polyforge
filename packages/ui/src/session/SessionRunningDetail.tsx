import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
import { backgroundId } from '@polyforge/contract';
import type { BackgroundTask, ToolArgs } from '@polyforge/contract';
import { CommandOutcomeUnknown, errorText } from '@polyforge/contract';
import type { BackgroundOutput, BackgroundTranscript, Transport } from '@polyforge/contract';
import { SafeSessionMarkdown } from '../kit/SafeSessionMarkdown.tsx';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { agentLabel, ToolCard } from './SessionTools.tsx';
import { elapsed, fullLog, logLimit, mergeLog } from './session-running.ts';
import type { LogRange } from './session-running.ts';
import { continueMarkdownLists } from '../kit/markdown-list-continuation.ts';
import { formatBytes } from '../kit/format.ts';
import { usePhone } from '../kit/mobile-shell.ts';
import { usePoll } from '../kit/poll.ts';
import { useNow } from '../kit/session-time.ts';
import { call } from '../kit/transport.ts';
import { clipToPanes } from './SessionPopover.tsx';
import { WorktreePanel } from './SubagentWorktree.tsx';
import './session-running-detail.css';
import { connectionLost } from '../kit/host-login.ts';
import { useAfterOutage } from '../kit/after-outage.ts';

// pi-web's cadence: an open task's log every 2 s while it runs, and once more after it ends; a sub-agent's session every 3 s.
const outputPollMs = 2_000;
const transcriptPollMs = 3_000;

/** Reads `read` now, every `everyMs` while `running` (and the page shows: poll.ts), and once more when it stops running. */
function useTaskRead<T>(read: () => Promise<T>, running: boolean, everyMs: number, apply: (value: T) => void) {
  const [error, setError] = useState('');
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const outage = useAfterOutage();
  usePoll(async signal => {
    try {
      const value = await read();
      if (signal.aborted) return;
      apply(value);
      setError('');
    } catch (failure) {
      if (signal.aborted) return;
      if (connectionLost(failure)) outage.lost();
      else setError(errorText(failure));
    }
  }, running ? everyMs : undefined, [running, outage.again]);
  return error;
}

/** A scroll box that stays at its end while the reader is there, and keeps its place when text is added above. */
function useFollow<T>(content: T) {
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const fromEnd = useRef<number>(undefined);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    if (fromEnd.current !== undefined) element.scrollTop = element.scrollHeight - fromEnd.current;
    else if (follow.current) element.scrollTop = element.scrollHeight;
    fromEnd.current = undefined;
  }, [content]);
  return {
    box,
    onScroll() {
      const element = box.current;
      if (element) follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
    },
    /** Before text is added above: keep what the reader sees where it is. */
    hold() {
      const element = box.current;
      if (element) fromEnd.current = element.scrollHeight - element.scrollTop;
    },
  };
}

/** A task's log: the tail, re-read while it runs; scrolling to the top (or 「加载更早日志」) reads the bytes before. */
function TaskLog({ read, running }: { read: (before?: number) => Promise<BackgroundOutput>; running: boolean }) {
  const [log, setLog] = useState<LogRange>();
  const [back, setBack] = useState<'idle' | 'loading' | 'unsupported'>('idle');
  const [backError, setBackError] = useState('');
  const paging = useRef(false);
  const error = useTaskRead(() => read(), running, outputPollMs, (next: BackgroundOutput) => setLog(range => mergeLog(range, next)));
  const view = useFollow(log);
  const full = Boolean(log && fullLog(log));

  async function earlier() {
    if (!log || log.start === 0 || paging.current || back === 'unsupported' || full) return;
    const before = log.start;
    paging.current = true;
    setBack('loading');
    try {
      const chunk = await read(before);
      // A host that serves only the tail answers with it: no scrolling back there.
      if (chunk.endByte !== before) return setBack('unsupported');
      view.hold();
      setLog(range => range?.start === before ? mergeLog(range, chunk) : range);
      setBackError('');
      setBack('idle');
    } catch (failure) {
      setBackError(errorText(failure));
      setBack('idle');
    } finally { paging.current = false; }
  }

  return <div className="session-running-detail-scroll" ref={view.box} tabIndex={0} role="region" aria-label="任务日志" onScroll={event => {
    view.onScroll();
    if (event.currentTarget.scrollTop < 32) void earlier();
  }}>
    {log && log.start > 0 && <p className="session-running-detail-more">
      {back === 'unsupported' ? '主机只提供日志末尾。' : full ? `已显示最近 ${formatBytes(logLimit)} 日志。`
        : <button type="button" disabled={back === 'loading'} onClick={() => void earlier()}>
          {back === 'loading' ? '正在读取更早日志…' : `加载更早日志（之前还有 ${formatBytes(log.start)}）`}</button>}
    </p>}
    {backError && <p className="session-running-detail-error" role="alert">{backError}</p>}
    {!log ? <p className="session-running-detail-muted" role="status">{error ? '' : '正在读取日志…'}</p>
      : log.total === 0 ? <p className="session-running-detail-muted">暂无输出。</p>
        : <pre className="session-running-detail-log">{log.text}</pre>}
    {error && <p className="session-running-detail-error" role="alert">读取日志失败：{error}</p>}
  </div>;
}

// pi-web's page of a sub-agent's process (CLAUDE_SUBAGENT_PAGE_SIZE): the first steps, the rest behind 「再显示 N 条」.
const stepPage = 25;

/**
 * A sub-agent's body as pi-web's (ClaudeSubagentBody): its task, its process — replies, calls in the session's own tool
 * cards, later prompts as 插话 — and, once it ended, its result. Its session is read now and re-read while it runs.
 */
function AgentBody({ read, running, prompt, result, waiting, onProfile, onTranscript }: {
  read: () => Promise<BackgroundTranscript>; running: boolean;
  /** It ended its turn to wait on background commands of its own: they come first, by state only. */
  waiting?: BackgroundTask['waiting'];
  /** The task as the starting call gave it, for a session whose first prompt the read left out. */
  prompt?: string;
  result?: string;
  onProfile: (profile: string) => void;
  onTranscript?: (transcript: BackgroundTranscript) => void;
}) {
  const [transcript, setTranscript] = useState<BackgroundTranscript>();
  const [all, setAll] = useState(false);
  const error = useTaskRead(read, running, transcriptPollMs, (next: BackgroundTranscript) => {
    setTranscript(next);
    onTranscript?.(next);
    if (next.subagentType) onProfile(next.subagentType);
  });
  const view = useFollow(transcript);
  const rows = transcript?.rows ?? [];
  // The first prompt is the task; a later one is a steer (from the page or the parent model).
  const first = transcript && !transcript.hasMore ? rows.findIndex(row => row.kind === 'message' && row.message.role === 'user') : -1;
  const firstRow = rows[first];
  const task = firstRow?.kind === 'message' ? firstRow.message.text : prompt;
  const steps = rows.filter((_, index) => index !== first);
  const shown = all ? steps : steps.slice(0, stepPage);
  return <div className="session-running-detail-scroll" ref={view.box} onScroll={view.onScroll}>
    {waiting && <WaitingTasks waiting={waiting} />}
    {task && <section className="session-running-detail-part" aria-label="任务">
      <h3>任务</h3>
      <pre className="session-running-detail-task" tabIndex={0}>{task}</pre>
    </section>}
    {!transcript ? <p className="session-running-detail-muted" role="status">{error ? '' : '正在读取子会话记录…'}</p>
      : <section className="session-running-detail-part" aria-label="过程">
        <h3>过程</h3>
        {transcript.hasMore && <p className="session-running-detail-muted">只显示最近的记录。</p>}
        {shown.length ? <div className="session-running-detail-steps">
          {shown.map((row, index) => row.kind === 'tool'
            // A call still running when its agent ended has no reported outcome.
            ? <ToolCard key={index} run={{ key: `detail:${index}`, name: row.name, args: row.args,
              status: row.status === 'running' && !running ? 'unknown' : row.status }} inline={false} settled={!running} open={false} />
            : <article key={index} className="session-running-detail-message" data-role={row.message.role}>
              {row.message.role === 'user' ? <><span>插话</span><p>{row.message.text}</p></> : <SafeSessionMarkdown text={row.message.text} />}
            </article>)}
          {steps.length > shown.length && <button type="button" className="session-link" onClick={() => setAll(true)}>
            再显示 {steps.length - shown.length} 条</button>}
        </div> : <p className="session-running-detail-muted">{running ? '还没有过程。' : '没有记录的过程。'}</p>}
      </section>}
    {!running && <section className="session-running-detail-part" aria-label="结果">
      <h3>结果</h3>
      {result?.trim() ? <div className="session-running-detail-result"><SafeSessionMarkdown text={result} /></div>
        : <p className="session-running-detail-muted">没有结果</p>}
    </section>}
    {error && <p className="session-running-detail-error" role="alert">读取子会话记录失败：{error}</p>}
  </div>;
}

/** The commands a waiting sub-agent waits on: what each runs, how long it has run, how it stands; never its output. */
function WaitingTasks({ waiting }: { waiting: NonNullable<BackgroundTask['waiting']> }) {
  const now = useNow(1_000, true);
  const left = waiting.tasks.filter(task => task.status === 'running').length;
  return <section className="session-running-detail-part" aria-label="等待的后台任务">
    <h3>等待后台任务（{left}）· 已等 {elapsed(waiting.since, now)}</h3>
    {waiting.tasks.length ? <ul className="session-running-detail-waiting">
      {waiting.tasks.map(task => <li key={task.taskId} data-status={task.status}>
        <span className="session-running-detail-waiting-label" title={task.label}>{task.label}</span>
        <span className="session-running-detail-waiting-time">{elapsed(task.startedAt, now)}</span>
        <span className="session-running-detail-waiting-state">{agentLabel[task.status]}</span>
      </li>)}
    </ul> : <p className="session-running-detail-muted">主机还没看到它起的后台命令。</p>}
  </section>;
}

/** Times a steer's text appears in the sub-agent's prompts (a replayed steer may share a prompt with others). */
const promptsWith = (transcript: BackgroundTranscript | undefined, text: string) =>
  transcript?.rows.filter(row => row.kind === 'message' && row.message.role === 'user' && row.message.text.includes(text)).length ?? 0;

/**
 * A steer in the box's list: `sending` until the host answers, then `queued`, `delivered` once it shows among the
 * agent's prompts; `failed` (refused, `error` says why) or `unknown` (the answer was lost) keep its text there.
 */
type SentSteer = { id: number; text: string; state: 'sending' | 'queued' | 'delivered' | 'failed' | 'unknown'; seen: number; error?: string };
/** What a sub-agent's 插话 box holds, kept in the session's `ComposerState`. */
export type Steering = { draft: string; sent: readonly SentSteer[];
  /** It goes through the main session (转话), which passes it on to an ended sub-agent too. */
  relayed?: true };
export const noSteering: Steering = { draft: '', sent: [] };
type UpdateSteering = (update: (current: Steering) => Steering) => void;
/** A steer that did not go, or may not have, has its words in the list alone. */
export const unsentSteering = ({ draft, sent }: Steering) =>
  Boolean(draft.trim()) || sent.some(item => item.state === 'failed' || item.state === 'unknown');
const steerStateLabel = { sending: '正在发送…', queued: '已排队', delivered: '已送达', failed: '未送达', unknown: '结果未知' } as const;
const steerLimit = 8 * 1024;

/**
 * 「插话」 for a running Pi sub-agent (`task.steerable`): the text goes to the agent's queue and reaches it after its
 * current step — including a command it is running — before its next model call; nothing is interrupted. A steer leaves
 * the box at once and is listed as 「正在发送…」, 「已排队」 once the host confirms it and 「已送达」 once it
 * shows up among the agent's prompts in its session; the next one goes once it is queued. A refused one stays listed
 * with the reason, 「重试」 and 「改后重发」 (back into the box); one whose outcome is unknown offers 「改后重发」 only, and
 * reads as 「已送达」 if it shows up in the session after all. Enter sends, Shift+Enter breaks the line. The box is the
 * panel's foot for any sub-agent, as pi-web's: one that takes no steer has it disabled, with why.
 */
function SteerBox({ held: { draft, sent }, update, send, transcript, reason, hint = '当前这一步（含正在运行的命令）结束后送达，不会打断它' }: {
  held: Steering; update: UpdateSteering;
  send: (message: string) => Promise<void>; transcript?: BackgroundTranscript;
  /** Why nothing can be sent now: the box shows it and stays disabled. */
  reason?: string;
  /** How a sent text reaches the agent, on 发送. */
  hint?: string;
}) {
  const phone = usePhone();
  const setDraft = (next: (draft: string) => string) => update(current => ({ ...current, draft: next(current.draft) }));
  const setSent = (next: (items: readonly SentSteer[]) => readonly SentSteer[]) => update(current => ({ ...current, sent: next(current.sent) }));
  const latest = useRef(transcript);
  useLayoutEffect(() => { latest.current = transcript; });

  useEffect(() => {
    const arrived = (item: SentSteer) => (item.state === 'queued' || item.state === 'unknown') && promptsWith(transcript, item.text) > item.seen;
    if (sent.some(arrived)) setSent(items => items.map(item => arrived(item) ? { ...item, state: 'delivered', error: undefined } : item));
  }, [transcript]); // eslint-disable-line react-hooks/exhaustive-deps -- Each read of the transcript is judged once.

  const text = draft.trim();
  const tooLong = new TextEncoder().encode(text).length > steerLimit;
  const sending = sent.some(item => item.state === 'sending');

  async function go(id: number, message: string) {
    const change = (next: Partial<SentSteer>) => setSent(items => items.map(item => item.id === id ? { ...item, ...next } : item));
    try {
      await send(message);
      change({ state: 'queued', error: undefined });
    } catch (error) {
      change({ state: error instanceof CommandOutcomeUnknown ? 'unknown' : 'failed', error: errorText(error) });
    }
  }

  function submit() {
    if (reason || !text || tooLong || sending) return;
    const id = (sent.at(-1)?.id ?? 0) + 1;
    // Kept: the three latest, and every one that still needs the reader.
    setSent(items => [...items, { id, text, state: 'sending' as const, seen: promptsWith(latest.current, text) }]
      .filter((item, index, all) => index >= all.length - 3 || item.state === 'failed' || item.state === 'unknown'));
    setDraft(current => current.trim() === text ? '' : current);
    void go(id, text);
  }

  function retry(item: SentSteer) {
    if (sending) return;
    setSent(items => items.map(other => other.id === item.id ? { ...other, state: 'sending', error: undefined } : other));
    void go(item.id, item.text);
  }

  function restore(item: SentSteer) {
    setSent(items => items.filter(other => other.id !== item.id));
    setDraft(current => current.trim() ? `${item.text}\n\n${current}` : item.text);
  }

  return <form className="session-running-steer" aria-label="插话" onSubmit={event => { event.preventDefault(); submit(); }}>
    {(reason || tooLong) && <p className="session-running-detail-muted">{tooLong ? `插话最长 ${formatBytes(steerLimit)}。` : reason}</p>}
    {/* The main composer's box (SessionView): the text and 发送 in one bordered row. */}
    <div className="session-composer-box">
      <div className="session-input-row">
        <textarea ref={continueMarkdownLists} aria-label="插话内容" rows={1} value={draft} disabled={Boolean(reason)}
          placeholder="给子 Agent 补充说明…" onChange={event => { const { value } = event.target; setDraft(() => value); }} onKeyDown={event => {
            // On a phone Enter only breaks the line; 发送 sends.
            if (phone || event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            submit();
          }} />
        <div className="session-send-group"><div className="session-actions">
          <button type="submit" className="primary session-command session-send" aria-label="发送"
            title={sending ? '上一条插话排队后可发送' : hint}
            disabled={Boolean(reason) || !text || tooLong || sending}><SessionIcon name="send" /></button>
        </div></div>
      </div>
    </div>
    {sent.length > 0 && <ol className="session-running-steer-sent" aria-label="已发送的插话">
      {sent.map(item => <li key={item.id} data-state={item.state}>
        <span className="session-running-steer-text" title={item.text}>{item.text}</span>
        <span className="session-tool-pill" role="status">{steerStateLabel[item.state]}</span>
        {(item.state === 'failed' || item.state === 'unknown') && <>
          <p className="session-running-detail-error" role="alert">
            {item.state === 'unknown' ? `插话结果未知：${item.error}` : `插话未送达：${item.error}`}</p>
          <span className="session-running-steer-actions">
            {item.state === 'failed' && <button type="button" className="session-link" disabled={sending} onClick={() => retry(item)}>重试</button>}
            <button type="button" className="session-link" onClick={() => restore(item)}>改后重发</button>
          </span>
        </>}
      </li>)}
    </ol>}
  </form>;
}

// The panel's height once the reader dragged its top edge, kept on this device (pi-web's subagent panel keeps its own
// so); the shortest it gets, and a key press's step.
const heightKey = 'polyforge.session-detail-height';
const minHeight = 160;
const heightStep = 32;

function storedHeight(): number | undefined {
  try {
    const value = Number(globalThis.localStorage?.getItem(heightKey));
    return Number.isFinite(value) && value >= minHeight ? value : undefined;
  } catch { return undefined; }
}

function storeHeight(height: number): void {
  try { globalThis.localStorage?.setItem(heightKey, String(Math.round(height))); } catch { /* storage denied: this panel only */ }
}

/**
 * The panel's height: unset (its CSS default) until the reader drags its top edge or moves it with the arrow keys; it
 * stays between minHeight and the room above the composer (the transcript the panel floats over).
 */
function usePanelHeight(root: { current: HTMLElement | null }) {
  const [height, setHeight] = useState(storedHeight);
  const drag = useRef<{ pointer: number; y: number; from: number }>(undefined);
  const clamp = (value: number) => {
    const room = parseFloat(root.current?.style.getPropertyValue('--frame-height') ?? '');
    return Math.round(Math.max(minHeight, room ? Math.min(value, room - 8) : value));
  };
  const resize = (value: number) => {
    const next = clamp(value);
    setHeight(next);
    return next;
  };
  return {
    height,
    style: height === undefined ? undefined : { '--session-detail-height': `${height}px` } as CSSProperties,
    handle: {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        if (event.button !== 0 || !root.current) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointer: event.pointerId, y: event.clientY, from: root.current.getBoundingClientRect().height };
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const from = drag.current;
        if (from?.pointer === event.pointerId) resize(from.from + from.y - event.clientY);
      },
      onPointerUp(event: PointerEvent<HTMLElement>) {
        const from = drag.current;
        if (from?.pointer !== event.pointerId) return;
        drag.current = undefined;
        storeHeight(resize(from.from + from.y - event.clientY));
      },
      onPointerCancel() { drag.current = undefined; },
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        const from = root.current?.getBoundingClientRect().height ?? minHeight;
        storeHeight(resize(from + (event.key === 'ArrowUp' ? heightStep : -heightStep)));
      },
    },
  };
}

// Gives the CSS the edges of the panel's room: the transcript's frame, down to the open running list, whose other rows
// stay in reach; a list that would leave less than 60% of the frame, or 240 px, is covered.
function placeDetail(box: HTMLElement, list?: Element | null) {
  const frame = box.parentElement!.getBoundingClientRect();
  const over = list?.matches(':popover-open') ? list.getBoundingClientRect().top : frame.bottom;
  const foot = Math.min(frame.bottom, Math.max(over, frame.top + Math.max(240, frame.height * .6)));
  const edges = { left: frame.left, right: window.innerWidth - frame.right, bottom: window.innerHeight - foot, width: frame.width, height: foot - frame.top };
  for (const [name, value] of Object.entries(edges)) box.style.setProperty(`--frame-${name}`, `${value}px`);
  clipToPanes(box);
}

/**
 * The detail panel of a session's background work and sub-agents, opened from the running list or a sub-agent's card
 * (pi-web's subagent and task panels): it floats over the foot of the transcript, right above the running list and the
 * composer, one at a time. Its head: kind or profile, name, the status line — state, time, a task's 「停止」 (asked twice)
 * and 「定位」 (its card) at its right — and 「关闭」. A press outside it and the list or a Tab out of it closes it. A task's body is its log; a sub-agent's its task, process and result, with the 插话 box
 * at its foot (disabled, with why, when the host cannot steer it). It re-reads while the
 * work runs and follows its reports, so work that ends while it is open stays shown with how it ended. Its top edge
 * drags its height (the arrow keys move it too; kept on this device). Non-modal: Esc or 「关闭」 closes it, and focus
 * returns to where it was.
 */
export function SessionRunningDetail({ transport, connectionKey, sessionId, harness, readOnly, task, args, result, relay, steering = noSteering, onSteering, onClose, onOpenCard }: {
  transport: Transport;
  connectionKey: string;
  sessionId: string;
  harness: string;
  /** A Step's record: no 停止, no 插话 or 转话, no worktree removal. */
  readOnly: boolean;
  task: BackgroundTask;
  /** The arguments of the call that started it, when its card is known. */
  args?: ToolArgs;
  /** A sub-agent's result as its card has it. */
  result?: string;
  /**
   * 转话, for a Claude sub-agent (which takes no steer of the host's): `send` hands `message` to the main session to pass
   * on, `ready` says whether it could now; each answers why not, else nothing. `foreground`: the agent runs in the
   * foreground, so the host moves it to the background before the text goes.
   */
  relay?: { send: (message: string) => string | undefined; ready: () => string | undefined; foreground?: true };
  /** What its 插话 box holds, and the box's changes to it. */
  steering?: Steering;
  onSteering: UpdateSteering;
  onClose: () => void;
  /** Shows the call's card in the transcript. */
  onOpenCard?: (key: string) => void;
}) {
  const running = task.status === 'running';
  const agent = task.kind === 'agent';
  const target = { key: connectionKey, id: sessionId, taskId: task.taskId };
  const now = useNow(1_000, running);
  const [endedAt, setEndedAt] = useState<number>();
  const [profile, setProfile] = useState<string>();
  const [transcript, setTranscript] = useState<BackgroundTranscript>();
  const [confirming, setConfirming] = useState(false);
  const [stop, setStop] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [stopError, setStopError] = useState('');
  const root = useRef<HTMLElement>(null);
  const panel = usePanelHeight(root);
  const phone = usePhone();

  useEffect(() => {
    if (!running) {
      setEndedAt(at => at ?? Date.now());
      setConfirming(false);
      return;
    }
    setEndedAt(undefined);
  }, [running]);

  useLayoutEffect(() => {
    const box = root.current!;
    const list = box.closest('.session-view')?.querySelector('.session-running-popover');
    box.showPopover();
    const place = () => placeDetail(box, list);
    place();
    const resize = new ResizeObserver(place);
    for (const edge of [box.parentElement, list]) if (edge) resize.observe(edge);
    window.addEventListener('scroll', place, true);
    return () => {
      resize.disconnect();
      window.removeEventListener('scroll', place, true);
    };
  }, []);
  // Focus moves into the drawer when it opens and back to the opener when it closes, or to the session's composer once
  // the opener is gone (the 后台 button goes with the last running work) — unless a press or the focus went elsewhere,
  // which keeps the focus where the reader put it.
  const keepFocus = useRef(false);
  useLayoutEffect(() => {
    const opener = document.activeElement;
    const view = root.current?.closest('.session-view');
    root.current?.focus({ preventScroll: true });
    return () => {
      if (keepFocus.current || document.activeElement?.closest('.session-running')) return; // On the row that switches it.
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
      // A row goes with its work: the open list's button (it comes first), for the next Esc to close the list.
      // A step's record has no composer: its flyout, for the next Esc to close that.
      else (view?.querySelector<HTMLElement>('.session-background[aria-expanded="true"], .session-composer textarea')
        ?? view?.closest('dialog'))?.focus({ preventScroll: true });
    };
  }, []);
  const latest = useRef({ onClose, confirming });
  useLayoutEffect(() => { latest.current = { onClose, confirming }; });
  const inList = (target: unknown) => target instanceof Element && target.closest('.session-running-popover') !== null;
  const dismiss = () => {
    keepFocus.current = true;
    latest.current.onClose();
  };
  // A press anywhere else closes it; the running list switches it instead, and a stop waiting for its confirmation keeps it.
  useEffect(() => {
    const press = (event: globalThis.PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || root.current?.contains(target) || latest.current.confirming) return;
      if (inList(target)) return;
      dismiss();
    };
    // It lies over the list: Esc closes it first, also with the focus in the list or nowhere.
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.target !== document.body && !inList(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      root.current?.focus({ preventScroll: true }); // React would keep a focus that stays in the page.
      latest.current.onClose();
    };
    const gone = new AbortController();
    document.addEventListener('pointerdown', press, { capture: true, signal: gone.signal });
    document.addEventListener('keydown', escape, { capture: true, signal: gone.signal });
    return () => gone.abort();
  }, []);

  async function confirmStop() {
    setStop('sending');
    setStopError('');
    try {
      await call(transport, 'stopBackground', target);
      setStop('sent');
    } catch (failure) {
      setStopError(errorText(failure));
      setStop('idle');
    }
    setConfirming(false);
  }

  const kindProfile = profile ?? (typeof args?.subagent_type === 'string' && args.subagent_type ? args.subagent_type : args ? 'general-purpose' : undefined);
  const prompt = typeof args?.prompt === 'string' ? args.prompt : undefined;
  // A Claude agent takes text through the main session (SendMessage), also once it ended (it runs again): it needs the
  // agent id, which is its task's.
  const relayed = harness === 'claude' && relay !== undefined;
  const steerReason = relayed ? (backgroundId(task.taskId) ? undefined : '还没拿到这个子 Agent 的 id，暂不能转话。')
    : !running ? '本次运行已结束，不能再发送消息。'
      : task.steerable ? undefined : harness === 'claude' ? '暂不能从这里给 Claude 的子 Agent 发消息。' : '主机不能给这个子 Agent 发消息。';
  const relayText = (message: string) =>
    `请用 SendMessage 把下面这段话原样转给 subagent ${task.taskId}（${task.label || task.taskId}），不要做别的：\n${message}`;
  const jump = task.toolKey && onOpenCard ? task.toolKey : undefined;
  // pi-web's panel head: the kind (a sub-agent's profile), the name, the status line — the state (pulsing while it runs),
  // the time, a task's 停止 and 定位 — and 关闭. A sub-agent's is one line; a task's status line goes under its command. A phone's is two:
  // the name and 关闭, then the rest.
  return <section ref={root} popover="manual" className="session-running-detail" role="dialog" aria-label={agent ? '子 Agent 详情' : '后台任务详情'}
    data-kind={task.kind} data-status={task.status} data-phone={phone || undefined} tabIndex={-1} style={panel.style} onBlur={event => {
      // The focus left for a control outside it and the list (Tab): it closes. A press without one is the pointer's to judge.
      const next = event.relatedTarget;
      if (next instanceof Element && !event.currentTarget.contains(next) && !inList(next) && !confirming) dismiss();
    }} onKeyDown={(event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation(); // A step's flyout around it stays.
      if (confirming) setConfirming(false);
      else onClose();
    }}>
    {/* The top edge: a drag (or ↑/↓) sets the panel's height. On a phone the panel keeps its default. */}
    {!phone && <div className="session-running-detail-resize" role="separator" aria-orientation="horizontal" aria-label="调整详情高度"
      aria-valuemin={minHeight} {...panel.height === undefined ? {} : { 'aria-valuenow': panel.height }} tabIndex={0} {...panel.handle} />}
    <header className="session-running-detail-head">
      {agent && kindProfile ? <code className="session-running-detail-kind" title="Profile">{kindProfile}</code>
        : <span className="session-running-detail-kind"><SessionIcon name={agent ? 'spark' : 'terminal'} />{agent ? '子 Agent' : '任务'}</span>}
      <h2 className={agent ? undefined : 'session-running-detail-command'} title={task.label}>{task.label || task.taskId}</h2>
      {/* The status line: state and time, its actions at its right. */}
      <div className="session-running-detail-state">
        <span className="session-running-detail-status" data-status={task.status}>{agentLabel[task.status]}</span>
        <span className="session-running-detail-time">{elapsed(task.startedAt, endedAt ?? now)}</span>
        {(jump || running && !agent && !readOnly) && <span className="session-running-detail-actions">
          {running && !agent && !readOnly && <button type="button" className="session-running-detail-action" data-action="stop" title="停止任务"
            disabled={stop !== 'idle' || confirming} onClick={() => { setStopError(''); setConfirming(true); }}>
            <SessionIcon name="stop" />停止</button>}
          {jump && <button type="button" className="session-running-detail-action" title="定位到卡片" onClick={() => onOpenCard?.(jump)}>
            {phone && <SessionIcon name="locate" />}定位</button>}
        </span>}
      </div>
      <button type="button" className="session-running-detail-icon" aria-label="关闭详情" title="关闭详情" onClick={onClose}>
        <SessionIcon name="close" />
      </button>
    </header>
    {confirming && <div className="session-running-detail-confirm" role="group" aria-label="确认停止">
      <span>停止这个后台任务？主机会结束它的进程。</span>
      <button type="button" className="session-running-detail-danger" autoFocus disabled={stop === 'sending'}
        onClick={() => void confirmStop()}>{stop === 'sending' ? '正在停止…' : '确认停止'}</button>
      <button type="button" onClick={() => setConfirming(false)}>取消</button>
    </div>}
    {stop === 'sent' && running && <p className="session-running-detail-muted session-running-detail-note" role="status">已请求停止，等待主机确认。</p>}
    {stopError && <p className="session-running-detail-error session-running-detail-note" role="alert">{stopError}</p>}
    {agent && task.worktree && <WorktreePanel worktree={task.worktree} running={running}
      {...readOnly ? {} : { read: () => call(transport, 'subagentWorktree', target), remove: () => call(transport, 'removeSubagentWorktree', target) }} />}
    {agent
      ? <AgentBody read={() => call(transport, 'backgroundTranscript', target)} running={running} prompt={prompt} result={result}
        waiting={running ? task.waiting : undefined}
        onProfile={setProfile} onTranscript={setTranscript} />
      : <TaskLog read={before => call(transport, 'backgroundOutput', before === undefined ? target : { ...target, before })} running={running} />}
    {agent && !readOnly && relayed && <SteerBox held={steering} update={change => onSteering(current => ({ ...change(current), relayed: true }))}
      transcript={transcript} reason={steerReason}
      hint={relay.foreground ? '先把它转到后台（转到后台后主会话不再等它的结果），再交给主会话用 SendMessage 转给它'
        : '交给主会话，由它用 SendMessage 转给这个子 Agent'}
      send={async message => {
        // A foreground agent's call holds the turn, and Claude takes a SendMessage to it only from the background. The
        // move cannot be undone, so it goes only once the main session could send.
        if (relay.foreground) {
          const notReady = relay.ready();
          if (notReady) throw new Error(notReady);
          await call(transport, 'detachAgent', target);
        }
        const refused = relay.send(relayText(message));
        if (refused) throw new Error(relay.foreground ? `已转到后台，但转话没有发出：${refused}` : refused);
      }} />}
    {agent && !readOnly && !relayed && <SteerBox held={steering} update={onSteering} transcript={transcript} reason={steerReason}
      send={message => call(transport, 'steerBackground', { ...target, message })} />}
  </section>;
}
