import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
import { backgroundId } from '@polyforge/contract';
import type { CatalogModel, BackgroundTask, ToolArgs } from '@polyforge/contract';
import { CommandOutcomeUnknown, errorText, randomUuid, WriteRefused } from '@polyforge/contract';
import type { BackgroundOutput, Session, Transport } from '@polyforge/contract';
import { effortLabel, harnessLabel } from '@polyforge/contract';
import { modelDisplay } from '../models/model-label.ts';
import { HarnessMark } from './HarnessIcon.tsx';
import type { StartedWork } from './StartedSessions.tsx';
import { readSession, startedStates, tellSession } from './started-session.ts';
import type { SessionTranscript } from './started-session.ts';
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
import { dockPopover } from './SessionRunningList.tsx';
import { WorktreePanel } from './SubagentWorktree.tsx';
import './session-running-detail.css';
import { connectionLost } from '../kit/host-login.ts';
import { useAfterOutage } from '../kit/after-outage.ts';

const outputPollMs = 2_000;
const transcriptPollMs = 3_000;

function useTaskRead<T>(read: () => Promise<T>, running: boolean, everyMs: number, apply: (value: T) => void) {
  const [error, setError] = useState('');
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
    hold() {
      const element = box.current;
      if (element) fromEnd.current = element.scrollHeight - element.scrollTop;
    },
  };
}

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

const stepPage = 25;

function AgentBody({ read, running, resumable, prompt, result, waiting, onProfile, onTranscript }: {
  read: () => Promise<SessionTranscript>; running: boolean;
  resumable?: boolean;
  waiting?: BackgroundTask['waiting'];
  prompt?: string;
  result?: string;
  onProfile: (profile: string) => void;
  onTranscript?: (transcript: SessionTranscript) => void;
}) {
  const [transcript, setTranscript] = useState<SessionTranscript>();
  const [all, setAll] = useState(false);
  const error = useTaskRead(read, running || Boolean(resumable), transcriptPollMs, (next: SessionTranscript) => {
    setTranscript(next);
    onTranscript?.(next);
    if (next.subagentType) onProfile(next.subagentType);
  });
  const view = useFollow(transcript);
  const rows = transcript?.rows ?? [];
  const first = transcript && !transcript.hasMore ? rows.findIndex(row => row.kind === 'message' && row.message.role === 'user') : -1;
  const firstRow = rows[first];
  const task = firstRow?.kind === 'message' ? firstRow.message.text : prompt ?? transcript?.prompt;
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
            ? <ToolCard key={index} run={{ key: `detail:${index}`, name: row.name, args: row.args,
              status: row.status === 'running' && !running ? 'unknown' : row.status }} inline={false} settled={!running} open={false} />
            : <article key={index} className="session-running-detail-message" data-role={row.message.role}>
              {row.message.role === 'user' ? <><span>插话</span><p>{row.message.text}</p></> : <SafeSessionMarkdown text={row.message.text} />}
            </article>)}
          {steps.length > shown.length && <button type="button" className="session-link" onClick={() => setAll(true)}>
            再显示 {steps.length - shown.length} 条</button>}
        </div> : <p className="session-running-detail-muted">{running ? '还没有过程。' : '没有记录的过程。'}</p>}
      </section>}
    {!running && (!resumable || transcript) && <section className="session-running-detail-part" aria-label="结果">
      <h3>结果</h3>
      {result?.trim() ? <div className="session-running-detail-result"><SafeSessionMarkdown text={result} /></div>
        : <p className="session-running-detail-muted">没有结果</p>}
    </section>}
    {error && <p className="session-running-detail-error" role="alert">读取子会话记录失败：{error}</p>}
  </div>;
}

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

const promptsWith = (transcript: SessionTranscript | undefined, text: string) =>
  transcript?.rows.filter(row => row.kind === 'message' && row.message.role === 'user' && row.message.text.includes(text)).length ?? 0;

type SentSteer = { id: number; requestId: string; text: string; state: 'sending' | 'queued' | 'delivered' | 'failed' | 'unknown'; seen: number; error?: string };
export type Steering = { draft: string; sent: readonly SentSteer[];
  relayed?: true;
  refused?: string };
export const noSteering: Steering = { draft: '', sent: [] };
type UpdateSteering = (update: (current: Steering) => Steering) => void;
const steerStateLabel = { sending: '正在发送…', queued: '已排队', delivered: '已送达', failed: '未送达', unknown: '结果未知' } as const;
const steerTone = { sending: undefined, queued: undefined, delivered: 'green', failed: 'red', unknown: 'red' } as const;
const steerLimit = 8 * 1024;

function SteerBox({ held: { draft, sent, refused }, update, send, toSession, transcript, reason, placeholder = '给子 agent 补充说明…', hint = '当前这一步（含正在运行的命令）结束后送达，不会打断它' }: {
  held: Steering; update: UpdateSteering;
  send: (message: string, requestId: string, again?: true) => Promise<void>; transcript?: SessionTranscript;
  toSession?: boolean;
  reason?: string;
  placeholder?: string;
  hint?: string;
}) {
  const phone = usePhone();
  const setDraft = (next: (draft: string) => string) => update(current => ({ ...current, draft: next(current.draft) }));
  const setSent = (next: (items: readonly SentSteer[]) => readonly SentSteer[]) => update(current => ({ ...current, sent: next(current.sent) }));
  const latest = useRef(transcript);
  useLayoutEffect(() => { latest.current = transcript; });

  useEffect(() => {
    const arrived = (item: SentSteer) => (item.state === 'queued' || item.state === 'unknown') && (toSession
      ? transcript?.requestIds?.includes(item.requestId) : promptsWith(transcript, item.text) > item.seen);
    if (sent.some(arrived)) setSent(items => items.map(item => arrived(item) ? { ...item, state: 'delivered', error: undefined } : item));
  }, [transcript]);

  const text = draft.trim();
  const tooLong = new TextEncoder().encode(text).length > steerLimit;
  const sending = sent.some(item => item.state === 'sending');

  async function go(item: Pick<SentSteer, 'id' | 'text' | 'requestId'>, again?: true) {
    const { id, text: message, requestId } = item;
    const change = (next: Partial<SentSteer>) => setSent(items => items.map(item => item.id === id ? { ...item, ...next } : item));
    try {
      await send(message, requestId, again);
      change({ state: 'queued', error: undefined });
    } catch (error) {
      const unknown = error instanceof CommandOutcomeUnknown || again && !(error instanceof WriteRefused);
      if (!toSession || unknown) return change({ state: unknown ? 'unknown' : 'failed', error: errorText(error) });
      restore(item);
      update(current => ({ ...current, refused: errorText(error) }));
    }
  }

  function submit() {
    if (reason || !text || tooLong || sending) return;
    const item = { id: (sent.at(-1)?.id ?? 0) + 1, requestId: randomUuid(), text };
    update(current => ({ ...current, refused: undefined }));
    setSent(items => [...items, { ...item, state: 'sending' as const, seen: promptsWith(latest.current, text) }]
      .filter((item, index, all) => index >= all.length - 3 || item.state === 'failed' || item.state === 'unknown'));
    setDraft(current => current.trim() === text ? '' : current);
    void go(item);
  }

  function retry(item: SentSteer) {
    if (sending) return;
    setSent(items => items.map(other => other.id === item.id ? { ...other, state: 'sending', error: undefined } : other));
    void go(item, item.state === 'unknown' || undefined);
  }

  function restore(item: Pick<SentSteer, 'id' | 'text'>) {
    setSent(items => items.filter(other => other.id !== item.id));
    setDraft(current => current.trim() ? `${item.text}\n\n${current}` : item.text);
  }

  return <form className="session-running-steer" aria-label="插话" onSubmit={event => { event.preventDefault(); submit(); }}>
    {(reason && draft || tooLong) && <p className="session-running-detail-muted">{tooLong ? `插话最长 ${formatBytes(steerLimit)}。` : reason}</p>}
    {refused && <p className="session-running-detail-error" role="alert">没送到：{refused}</p>}
    <div className="session-composer-box">
      <div className="session-input-row">
        <textarea ref={continueMarkdownLists} aria-label="插话内容" rows={1} value={draft} disabled={Boolean(reason)}
          placeholder={reason ?? placeholder} onChange={event => { const { value } = event.target; setDraft(() => value); }} onKeyDown={event => {
            if (phone || event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            submit();
          }} />
        <div className="session-send-group"><div className="session-actions">
          <button type="submit" className="primary session-command session-send" data-tap aria-label="发送"
            title={sending ? '上一条插话排队后可发送' : hint}
            disabled={Boolean(reason) || !text || tooLong || sending}><SessionIcon name="send" /></button>
        </div></div>
      </div>
    </div>
    {sent.length > 0 && <ol className="session-running-steer-sent" aria-label="已发送的插话">
      {sent.map(item => <li key={item.id} data-state={item.state}>
        <span className="session-running-steer-text" title={item.text}>{item.text}</span>
        <span className="pf-tag" data-tone={steerTone[item.state]} role="status">{steerStateLabel[item.state]}</span>
        {(item.state === 'failed' || item.state === 'unknown') && <>
          <p className="session-running-detail-error" role="alert">
            {item.state === 'unknown' ? `插话结果未知：${item.error}` : `插话未送达：${item.error}`}</p>
          <span className="session-running-steer-actions">
            {(toSession || item.state === 'failed') && <button type="button" className="session-link" disabled={sending} onClick={() => retry(item)}>重试</button>}
            <button type="button" className="session-link" onClick={() => restore(item)}>改后重发</button>
          </span>
        </>}
      </li>)}
    </ol>}
  </form>;
}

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
  try { globalThis.localStorage?.setItem(heightKey, String(Math.round(height))); } catch {}
}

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

const leastRoom = { phone: 120, desktop: 240 };

function detailPlace(box: HTMLElement, view: Element, list: Element | null) {
  if (box.hasAttribute('data-phone')) return { frame: view.getBoundingClientRect(), below: view.querySelector(dockPopover.above), room: leastRoom.phone };
  const frame = box.parentElement!.getBoundingClientRect();
  return { frame, below: list?.matches(':popover-open') ? list : null, room: Math.max(leastRoom.desktop, frame.height * .6) };
}

function placeDetail(box: HTMLElement, view: Element, list: Element | null) {
  const { frame, below, room } = detailPlace(box, view, list);
  const free = below ? below.getBoundingClientRect().top : frame.bottom;
  const foot = Math.min(frame.bottom, Math.max(free, frame.top + room));
  const edges = { left: frame.left, right: window.innerWidth - frame.right, bottom: window.innerHeight - foot, width: frame.width, height: foot - frame.top };
  for (const [name, value] of Object.entries(edges)) box.style.setProperty(`--frame-${name}`, `${value}px`);
  clipToPanes(box);
}

export function SessionRunningDetail({ catalogModels, transport, connectionKey, sessionId, harness, readOnly, task, started, args, result, relay, steering = noSteering, onSteering, onClose, onOpenCard, onOpenSession, onActivity }: {
  transport: Transport;
  connectionKey: string;
  sessionId: string;
  catalogModels: readonly CatalogModel[];
  harness: Session['harness'];
  readOnly: boolean;
  task: BackgroundTask;
  started?: StartedWork;
  args?: ToolArgs;
  result?: string;
  relay?: { send: (message: string) => string | undefined; ready: () => string | undefined; foreground?: true };
  steering?: Steering;
  onSteering: UpdateSteering;
  onClose: () => void;
  onOpenCard?: (key: string) => void;
  onOpenSession?: () => void;
  onActivity?: () => void;
}) {
  const running = task.status === 'running';
  const agent = task.kind === 'agent';
  const target = { key: connectionKey, id: sessionId, taskId: task.taskId };
  const now = useNow(1_000, running);
  const [endedAt, setEndedAt] = useState<number>();
  const [profile, setProfile] = useState<string>();
  const [transcript, setTranscript] = useState<SessionTranscript>();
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
    const view = box.closest('.session-view')!;
    const list = view.querySelector('.session-running-popover');
    box.showPopover();
    const place = () => placeDetail(box, view, list);
    place();
    const resize = new ResizeObserver(place);
    for (const edge of [view, box.parentElement, list]) if (edge) resize.observe(edge);
    window.addEventListener('scroll', place, true);
    return () => {
      resize.disconnect();
      window.removeEventListener('scroll', place, true);
    };
  }, []);
  const keepFocus = useRef(false);
  useLayoutEffect(() => {
    const opener = document.activeElement;
    const view = root.current?.closest('.session-view');
    root.current?.focus({ preventScroll: true });
    return () => {
      if (keepFocus.current || document.activeElement?.closest('.session-running')) return;
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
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
  useEffect(() => {
    const press = (event: globalThis.PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || root.current?.contains(target) || latest.current.confirming) return;
      if (inList(target)) return;
      dismiss();
    };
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

  const own = { key: connectionKey, id: task.taskId };
  const lastReply = transcript?.lastReply;
  const effort = lastReply?.effort && effortLabel(lastReply.effort);
  const modelLine = lastReply && <span className="session-running-detail-model">
    {[modelDisplay(catalogModels, lastReply.model).name, effort].filter(Boolean).join(' · ')}</span>;
  const said = started ? transcript?.rows.flatMap(row => row.kind === 'message' ? [row.message] : []) ?? [] : [];
  const from = task.startedAt ?? said.findLast(message => message.role === 'user' && message.timestamp)?.timestamp;
  const kindProfile = profile ?? (typeof args?.subagent_type === 'string' && args.subagent_type ? args.subagent_type : args ? 'general-purpose' : undefined);
  const prompt = typeof args?.prompt === 'string' ? args.prompt : undefined;
  const relayed = !started && harness === 'claude' && relay !== undefined;
  const steerReason = started ? started.state === 'awaiting' ? '它在等你答复，答复后再发。' : undefined
    : relayed ? (backgroundId(task.taskId) ? undefined : '还没拿到这个子 agent 的 id，暂不能转话。')
    : !running ? '本次运行已结束，不能再发送消息。'
      : task.steerable ? undefined : harness === 'claude' ? '暂不能从这里给 Claude 的子 agent 发消息。' : '主机不能给这个子 agent 发消息。';
  const relayText = (message: string) =>
    `请用 SendMessage 把下面这段话原样转给 subagent ${task.taskId}（${task.label || task.taskId}），不要做别的：\n${message}`;
  const jump = task.toolKey && onOpenCard ? task.toolKey : undefined;
  return <section ref={root} popover="manual" className="session-running-detail" role="dialog" aria-label={agent ? '子 agent 详情' : '后台任务详情'}
    data-kind={task.kind} data-status={task.status} data-phone={phone || undefined} data-keyboard-slide="" tabIndex={-1} style={panel.style} onBlur={event => {
      const next = event.relatedTarget;
      if (next instanceof Element && !event.currentTarget.contains(next) && !inList(next) && !confirming) dismiss();
    }} onKeyDown={(event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (confirming) setConfirming(false);
      else onClose();
    }}>
    {!phone && <div className="session-running-detail-resize" role="separator" aria-orientation="horizontal" aria-label="调整详情高度"
      aria-valuemin={minHeight} {...panel.height === undefined ? {} : { 'aria-valuenow': panel.height }} tabIndex={0} {...panel.handle} />}
    <header className="session-running-detail-head">
      {started ? <span className="session-running-detail-kind"><HarnessMark harness={started.row.harness} />
        {started.row.agent?.name ?? harnessLabel(started.row.harness)}</span>
        : agent && kindProfile ? <code className="session-running-detail-kind" title="Profile"><SessionIcon name="spark" />{kindProfile}</code>
        : <span className="session-running-detail-kind"><SessionIcon name={agent ? 'spark' : 'terminal'} />{agent ? '子 agent' : '任务'}</span>}
      <h2 className={agent ? undefined : 'session-running-detail-command'} title={task.label}>{task.label || task.taskId}</h2>
      <div className="session-running-detail-state">
        <span className="session-running-detail-status" data-status={started?.state === 'ended' ? undefined : task.status} data-activity={started?.state}>
          {started ? startedStates[started.state] : agentLabel[task.status]}</span>
        <span className="session-running-detail-time">{elapsed(from, started && !running ? said.at(-1)?.timestamp ?? now : endedAt ?? now)}</span>
        {!phone && modelLine}
        {(jump || onOpenSession || running && !agent && !readOnly) && <span className="session-running-detail-actions">
          {running && !agent && !readOnly && <button type="button" className="session-running-detail-action" title="停止任务"
            disabled={stop !== 'idle' || confirming} onClick={() => { setStopError(''); setConfirming(true); }}>
            <SessionIcon name="stop" />停止</button>}
          {jump && <button type="button" className="session-running-detail-action" title="定位到卡片" onClick={() => onOpenCard?.(jump)}>
            {phone && <SessionIcon name="locate" />}定位</button>}
          {onOpenSession && <button type="button" className="session-running-detail-action" onClick={onOpenSession}>打开完整会话</button>}
        </span>}
      </div>
      {phone && modelLine}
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
      ? <AgentBody read={() => started ? readSession(transport, own) : call(transport, 'backgroundTranscript', target)} running={running} resumable={Boolean(started)} prompt={prompt}
        result={started ? said.slice(said.findLastIndex(({ role }) => role === 'user') + 1).findLast(({ role }) => role === 'assistant')?.text : result}
        waiting={running ? task.waiting : undefined}
        onProfile={setProfile} onTranscript={setTranscript} />
      : <TaskLog read={before => call(transport, 'backgroundOutput', before === undefined ? target : { ...target, before })} running={running} />}
    {agent && !readOnly && relayed && <SteerBox held={steering} update={change => onSteering(current => ({ ...change(current), relayed: true }))}
      transcript={transcript} reason={steerReason}
      hint={relay.foreground ? '先把它转到后台（转到后台后主会话不再等它的结果），再交给主会话用 SendMessage 转给它'
        : '交给主会话，由它用 SendMessage 转给这个子 agent'}
      send={async message => {
        // Claude takes a SendMessage to an agent only from the background, and the move cannot be undone.
        if (relay.foreground) {
          const notReady = relay.ready();
          if (notReady) throw new Error(notReady);
          await call(transport, 'detachAgent', target);
        }
        const refused = relay.send(relayText(message));
        if (refused) throw new Error(relay.foreground ? `已转到后台，但转话没有发出：${refused}` : refused);
      }} />}
    {agent && !readOnly && !relayed && <SteerBox held={steering} update={onSteering} transcript={transcript} reason={steerReason}
      {...started && { toSession: true, placeholder: '给它发话…', hint: running ? '当前这一步结束后送达' : '接着它原来的会话做' }}
      send={(message, requestId, again) => started ? tellSession(transport, own, message, requestId, again).then(onActivity) : call(transport, 'steerBackground', { ...target, message })} />}
  </section>;
}
