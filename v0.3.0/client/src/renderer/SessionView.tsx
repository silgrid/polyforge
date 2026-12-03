import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, KeyboardEvent } from 'react';
import { CommandOutcomeUnknown, errorText, harnessLabel, runtimeCapability, WriteRefused } from '../shared/contract.ts';
import type { Answer, BackgroundTask, Connection, ContextUsage, DeliveryMode, Dialog, EventPacket, History, ImageAttachment, Lease, Message, Session, Transport } from '../shared/contract.ts';
import { randomUuid } from '../shared/wire.ts';
import { copyText } from './clipboard.ts';
import { SafeSessionMarkdown } from './SafeSessionMarkdown.tsx';
import { ContextUsageDetail } from './ContextUsageDetail.tsx';
import { usePullRefresh } from './pull-refresh.ts';
import { checkAttachmentLimits, pastedFiles, prepareAttachments, SessionAttachments } from './SessionAttachments.tsx';
import type { ComposerAttachment } from './SessionAttachments.tsx';
import { emptyToolRuns, reduceToolRuns, SessionTools } from './SessionTools.tsx';
import type { MessageLook } from './SessionTools.tsx';
import { SessionRunningList } from './SessionRunningList.tsx';
import { SessionRunningDetail } from './SessionRunningDetail.tsx';
import { WorktreeActionsContext } from './SubagentWorktree.tsx';
import type { WorktreeActions } from './SubagentWorktree.tsx';
import { runningWork } from './session-running.ts';
import { modelDisplay } from './model-label.ts';
import { SessionIcon } from './SessionIcon.tsx';
import { SessionModelControls } from './SessionModelControls.tsx';
import type { HarnessChoice } from './SessionModelControls.tsx';
import type { ModelRef } from '../shared/harness-options.ts';
import { useSessionOptions } from './useSessionOptions.ts';
import { fileKind, previewSessionFile, sentAttachments, uploadSessionFile } from './session-upload.ts';
import type { FilePreview, SentAttachment } from './session-upload.ts';
import { call } from './transport.ts';
import { ErrorDetail, toast } from './ui/index.ts';
import { fetchWithLogin } from './host-login.ts';
import './pull-refresh.css';
import './session-view.css';
import './session-permissions.css';

const idle: Lease = { running: false, awaiting: false };
const empty: History = { messages: [], tools: [], entryIds: [], hasMore: false };
const retryDelays = [300, 900, 1_800];
// Container startup can outlast the short budget for an isolated SSE failure.
const outageDelays = [1_000, 2_000, 4_000, 8_000, ...Array<number>(9).fill(10_000)];
const stableStreamMs = 15_000;
const messageKey = (message: Message, index: number) => message.entryId !== undefined ? `entry-${message.entryId}` : `index-${index}`;
const messageTime = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const tokenCount = new Intl.NumberFormat('zh-CN');
const usagePercent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });
const emptyQueue = { steeringCount: 0, followUpCount: 0, steering: [] as string[], followUp: [] as string[] };
const copiedMs = 1_500;

export const forkUnknownText = '新会话结果未知，请刷新会话列表核对。';
/** 「新会话」 from a user message: the history row it starts before, while the workstation creates it or its outcome is unknown. */
export type ForkAttempt = { phase: 'submitting' | 'unknown'; entryId: string };

function remainingMessages(history: Message[], live: Message[]) {
  for (let count = Math.min(history.length, live.length); count > 0; count--) {
    if (history.slice(-count).every((message, index) => message.role === live[index].role && message.text === live[index].text)) {
      return live.slice(count);
    }
  }
  return live;
}

function keepLoadedHistory(previous: History, tail: History): History {
  if (!tail.hasMore) return tail;
  const firstId = tail.entryIds[0];
  const overlap = firstId === undefined ? -1 : previous.entryIds.indexOf(firstId);
  if (tail.before !== previous.before && overlap < 0) return tail;
  const prefix = previous.entryIds.slice(0, Math.max(0, overlap));
  const keep = new Set(prefix);
  return {
    ...previous,
    entryIds: [...prefix, ...tail.entryIds],
    messages: [...previous.messages.filter(item => item.entryId && keep.has(item.entryId)), ...tail.messages],
    tools: [...previous.tools.filter(item => keep.has(item.entryId)), ...tail.tools],
    notices: [...(previous.notices ?? []).filter(item => keep.has(item.entryId)), ...tail.notices ?? []],
  };
}

/** The history before row `entryId` (「从此处编辑」 shows the session as it continues). */
function historyBefore(history: History, entryId: string): History {
  const at = history.entryIds.indexOf(entryId);
  if (at < 0) return history;
  const kept = new Set(history.entryIds.slice(0, at));
  return {
    ...history,
    entryIds: history.entryIds.slice(0, at),
    messages: history.messages.filter(item => item.entryId !== undefined && kept.has(item.entryId)),
    tools: history.tools.filter(item => kept.has(item.entryId)),
    notices: history.notices?.filter(item => kept.has(item.entryId)),
  };
}

type OpenDialog = { dialog: Dialog; watch: string; attempted?: true };

type Blocks = Record<number, string>;

/**
 * The reply still streaming, kept out of SessionView's state: a chunk renders only the streaming row (StreamingMessage),
 * not the view and its history (review R1-15). The view keeps only whether there is streamed text.
 */
class StreamedReply {
  private blocks: Blocks = {};
  text = '';
  private readonly listeners = new Set<(text: string) => void>();

  /** Returns whether any text is streamed now. */
  update(next: Blocks | ((blocks: Blocks) => Blocks)): boolean {
    this.blocks = typeof next === 'function' ? next(this.blocks) : next;
    this.text = Object.values(this.blocks).join('\n');
    for (const listener of this.listeners) listener(this.text);
    return this.text !== '';
  }

  subscribe(listener: (text: string) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}

/**
 * A memory quoted into the next message; its text is appended only when the message is sent.
 * `truncated` marks a text cut to fit the prompt limit.
 */
export type MemoryReference = { id: string; title: string; text: string; truncated?: true };

export type ComposerState = {
  draft: string;
  attachments: ComposerAttachment[];
  references: MemoryReference[];
  attaching?: boolean;
  sending: boolean;
  sendUnknown: 'check' | 'review' | null;
  /** The user stopped the last turn; the runtime stays released until 恢复 or the next turn. */
  paused?: boolean;
  /** 「从此处编辑」: the history row id of the user message the next send replaces, with everything after it. */
  editing?: string;
};
export const emptyComposer: ComposerState = { draft: '', attachments: [], references: [], sending: false, sendUnknown: null };

const messageLimit = 100_000; // The workstation's prompt limit in UTF-16 units.
const truncationNote = '\n[记忆正文已截断]';
const referenceBlock = ({ title, text }: Pick<MemoryReference, 'title' | 'text'>) => `［引用记忆］${title}\n${text}`;

/**
 * The prompt text for a draft: the draft, then one `@path` line per uploaded file, then one
 * `［引用记忆］<title>\n<text>` block per memory reference, separated by blank lines.
 */
function composeMessage(draft: string, attachments: readonly ComposerAttachment[], references: readonly MemoryReference[]) {
  const files = attachments.flatMap(item => item.kind === 'file' ? [`@${item.path}`] : []);
  const extra = [files.join('\n'), ...references.map(referenceBlock)].filter(Boolean);
  if (!extra.length) return draft;
  return [draft.trimEnd(), ...extra].filter(part => part.trim()).join('\n\n');
}

/**
 * Attach a memory to the composer as its one removable reference, or detach it when it is already attached
 * (MemoryView's 引用到当前会话 / 取消引用). A session holds at most one reference: attaching another replaces it.
 * A text that does not fit the prompt limit is truncated and marked; with no room left at all the composer is
 * returned unchanged (the earlier reference stays), and MemoryView reports the memory as not attached.
 */
export function toggleReference(composer: ComposerState, memory: Pick<MemoryReference, 'id' | 'title' | 'text'>): ComposerState {
  if (composer.references.some(item => item.id === memory.id)) return { ...composer, references: [] };
  const normalize = (value: string) => value.replace(/\r\n?/g, '\n').replaceAll('\0', '�');
  const title = normalize(memory.title).replace(/\s+/g, ' ').trim() || '未命名记忆';
  const text = normalize(memory.text);
  const used = composeMessage(composer.draft, composer.attachments, []).length;
  const space = messageLimit - used - referenceBlock({ title, text: '' }).length - 2;
  if (space <= truncationNote.length) return composer;
  const reference: MemoryReference = text.length <= space ? { id: memory.id, title, text }
    : { id: memory.id, title, text: `${text.slice(0, space - truncationNote.length).replace(/[\uD800-\uDBFF]$/, '')}${truncationNote}`, truncated: true };
  return { ...composer, references: [reference] };
}

/** Where the session runs, shown as 「项目 · 工作机」 in the meta row. */
type SessionLocation = { project?: string; workstation: string };

// Reading positions survive the remount that a tab switch causes.
type ReadingPosition = { follow: boolean; top: number; anchor?: { key: string; offset: number } };
const readingPositions = new Map<string, ReadingPosition>();

export function SessionView({ transport, session, connection, onSettled, composer, updateComposer, onFork, fork, onForgetFork,
  sendKey = 'enter', location, harnessChoice, onManageConnections, readOnly }: {
  transport: Transport; session: Session; connection: Connection; onSettled: () => void;
  composer: ComposerState; updateComposer: (update: (current: ComposerState) => ComposerState) => void;
  /** 「新会话」 from the user message of history row `entryId`; App opens the new session in a new tab. */
  onFork?: (entryId: string) => Promise<void>;
  fork?: ForkAttempt;
  onForgetFork?: () => void;
  /** 'modifier' sends with Ctrl/⌘+Enter and leaves Enter for new lines. */
  sendKey?: 'enter' | 'modifier';
  location?: SessionLocation;
  /** Offered in the composer until the session has its first message. */
  harnessChoice?: HarnessChoice;
  onManageConnections?: () => void;
  /**
   * A deleted workspace's session (pass it archived): read-only history. `onContinue` starts a new session with a draft
   * that carries this one's gist (「另起新会话继续」).
   */
  readOnly?: { workspace: string; onContinue?: (draft: string) => void };
}) {
  const { id } = session;
  const { key } = connection;
  const unavailable = runtimeCapability(session.harness, connection.claude);
  const [history, setHistory] = useState<History>(empty);
  const [live, setLive] = useState<Message[]>([]);
  // The order live messages and calls reached this page: the turn in progress shows them interleaved as they happened.
  const arrival = useRef(0);
  const arrivals = useRef(new WeakMap<Message, number>());
  const [reply] = useState(() => new StreamedReply());
  const [streaming, setStreaming] = useState(false);
  const [tools, dispatchTools] = useReducer(reduceToolRuns, emptyToolRuns);
  const [status, setStatus] = useState<Lease>({ running: connection.list.running.includes(id), awaiting: connection.list.awaiting.includes(id) });
  const [leaseKnown, setLeaseKnown] = useState(false);
  const [loading, setLoading] = useState(true);
  const [paging, setPaging] = useState(false);
  const [ready, setReady] = useState(false);
  const { draft, attachments, references, sending, sendUnknown, attaching, editing } = composer;
  // 已暂停 lives in the composer state App.tsx keeps per session, so it survives the remount of a tab switch.
  const paused = Boolean(composer.paused);
  const composerUpdate = useRef(updateComposer);
  const setPaused = (value: boolean) => composerUpdate.current(current => Boolean(current.paused) === value ? current : { ...current, paused: value });
  const adding = useRef(false);
  const [resuming, setResuming] = useState(false);
  const [resumeFailed, setResumeFailed] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopPending, setStopPending] = useState(false);
  const [stopOverdue, setStopOverdue] = useState(false);
  const [dialogs, setDialogs] = useState<OpenDialog[]>([]);
  // Background work still running (Claude's background Bash and Monitor, the Pi extensions' tasks), for the running list.
  const [tasks, setTasks] = useState<BackgroundTask[]>([]);
  // The Pi background work whose detail drawer is open; it follows the task's reports, its end included.
  const [detail, setDetail] = useState<BackgroundTask>();
  // A tool card the running list asked to show: the fold that holds it opens, then the card is opened and brought into view.
  const [reveal, setReveal] = useState<{ key: string }>();
  // An isolated sub-agent's worktree on its card (SubagentWorktree.tsx): stable, so the memoised cards keep theirs.
  const worktreeActions = useMemo<WorktreeActions>(() => ({
    read: taskId => call(transport, 'subagentWorktree', { key, id, taskId }),
    remove: taskId => call(transport, 'removeSubagentWorktree', { key, id, taskId }),
  }), [transport, key, id]);
  const [error, setError] = useState('');
  const [streamError, setStreamError] = useState('');
  // The turn in progress reported a run error: when it ends, its process stays open (as a stopped turn's does).
  const [turnFailed, setTurnFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [queue, setQueue] = useState(emptyQueue);
  const [usage, setUsage] = useState<ContextUsage>();
  const [refreshing, setRefreshing] = useState(false);
  const [olderSentinel, setOlderSentinel] = useState<HTMLElement | null>(null);
  const api = useRef<{
    send: (text: string, images: ImageAttachment[], delivery?: DeliveryMode, editOf?: string) => Promise<void>;
    stop: () => Promise<'requested' | 'idle'>;
    resume: () => Promise<void>;
    refresh: () => Promise<boolean>;
    older: () => Promise<void>;
    answer: (request: OpenDialog, answer: Answer) => Promise<void>;
  } | null>(null);
  const notify = useRef(onSettled);
  const thread = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const summaryId = useId();
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [turnTarget, setTurnTarget] = useState<string>();
  const turnPrefix = useId();
  const rail = useRef<HTMLElement>(null);
  const positionKey = `${key}:${id}`;
  const restoring = useRef(readingPositions.get(positionKey));
  const follow = useRef(restoring.current?.follow ?? true);
  const savePosition = useRef(0);
  const beforePrepend = useRef<{ height: number; top: number } | null>(null);
  useLayoutEffect(() => { notify.current = onSettled; }, [onSettled]);
  useLayoutEffect(() => { composerUpdate.current = updateComposer; }, [updateComposer]);
  useLayoutEffect(() => {
    const el = thread.current;
    if (!el) return;
    const anchor = beforePrepend.current;
    const saved = restoring.current;
    if (anchor) {
      el.scrollTop = anchor.top + el.scrollHeight - anchor.height;
      beforePrepend.current = null;
    } else if (saved && !loading) {
      // Return to the message that was at the top when this tab was last shown.
      restoring.current = undefined;
      const target = saved.anchor && [...el.querySelectorAll<HTMLElement>('[data-message-key]')]
        .find(item => item.dataset.messageKey === saved.anchor!.key);
      if (saved.follow) el.scrollTop = el.scrollHeight;
      else el.scrollTop = target ? el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.anchor!.offset : saved.top;
    } else if (follow.current) el.scrollTop = el.scrollHeight;
    // `status`: the line that a running turn is at work comes and goes with it.
  }, [history, live, streaming, tools, loading, status]);
  // The streaming row follows its own chunks (the view does not render for them): the thread keeps its tail in view.
  const followReply = useCallback(() => {
    const el = thread.current;
    if (el && follow.current && !beforePrepend.current && !restoring.current) el.scrollTop = el.scrollHeight;
  }, []);
  useEffect(() => () => cancelAnimationFrame(savePosition.current), []);
  useLayoutEffect(() => {
    const el = thread.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (follow.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!stopPending || !status.running) return;
    const timer = setTimeout(() => {
      setStopPending(false);
      setStopOverdue(true);
    }, 8_000);
    return () => clearTimeout(timer);
  }, [stopPending, status.running]);

  useEffect(() => {
    let closed = false;
    let current = idle;
    let serial = 0;
    let historyRead = 0;
    let historyView = empty;
    let paged = false;
    let pagePending = false;
    let lastSync = 0;
    let streamFailed = false;
    let suspended = false;
    let connectedAt = 0;
    let retryIndex = 0;
    let outageFailures = 0;
    let retryInFlight = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let watcher: { token: string; promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } | undefined;
    const address = { key, id };
    const showError = (failure: unknown) => { if (!closed) setError(errorText(failure)); };
    const setBlocks = (next: Blocks | ((blocks: Blocks) => Blocks)) => setStreaming(reply.update(next));

    async function readHistory(recovering = false) {
      const revision = ++historyRead;
      try {
        const value = await call(transport, 'history', address);
        if (closed || historyRead !== revision) return false;
        historyView = paged ? keepLoadedHistory(historyView, value) : value;
        if (historyView === value) paged = false;
        setHistory(historyView);
        // After a gap the durable snapshot can contain messages that never appeared in SSE.
        setLive(messages => recovering ? [] : remainingMessages(value.messages, messages));
        return true;
      } catch (failure) {
        if (historyRead === revision) showError(failure);
        return false;
      } finally { if (!closed && historyRead === revision) setLoading(false); }
    }

    function report(value: Lease) {
      current = value;
      setStatus(value);
      setLeaseKnown(true);
      // A turn started from anywhere ends the pause, also one first seen after a tab switch.
      if (value.running) setPaused(false);
      else {
        dispatchTools({ type: 'turn-end' });
        setStopPending(false);
        setStopOverdue(false);
      }
    }

    function failed(text: string) {
      if (watcher) {
        watcher.reject(new Error(text));
        void call(transport, 'unwatch', { key, watch: watcher.token }).catch(() => undefined);
        watcher = undefined;
      }
      if (connectedAt && Date.now() - connectedAt >= stableStreamMs) retryIndex = 0;
      connectedAt = 0;
      streamFailed = true;
      dispatchTools({ type: 'stream-gap' });
      setReady(false);
      setDialogs([]);
      setTasks([]);
      setStreamError(text);
      scheduleRecovery();
    }

    function scheduleRecovery() {
      if (closed || retryInFlight || retryTimer !== undefined) return;
      const delay = outageFailures ? outageDelays[outageFailures - 1] : retryDelays[retryIndex];
      if (!streamFailed || delay === undefined || document.visibilityState !== 'visible') {
        setRetrying(false);
        return;
      }
      setRetrying(true);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (document.visibilityState === 'visible') void recover();
        else setRetrying(false);
      }, delay);
    }

    async function recover() {
      if (closed || retryInFlight) return;
      retryInFlight = true;
      setRetrying(true);
      try {
        const [lease, loaded] = await Promise.all([sync(false, true), readHistory(true)]);
        if (closed) return false;
        if (!lease || !loaded) {
          outageFailures++;
          return false;
        }
        outageFailures = 0;
        setError('');
        setBlocks({});
        if (!lease.running) {
          streamFailed = false;
          retryIndex = 0;
          setStreamError('');
        } else if (document.visibilityState === 'visible') {
          // Clear the pre-gap partial before the server publishes its live snapshot.
          retryIndex++;
          await watch();
        }
        return true;
      } catch { return false; /* failed() has published the stream error */ }
      finally {
        retryInFlight = false;
        scheduleRecovery();
      }
    }

    function watch() {
      if (watcher) return watcher.promise;
      suspended = false;
      const token = randomUuid();
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      watcher = { token, promise, resolve, reject };
      void call(transport, 'watch', { ...address, watch: token }).catch(failure => {
        if (!closed && watcher?.token === token) failed(errorText(failure));
      });
      return promise;
    }

    async function sync(attach = true, recovering = false) {
      if (closed || unavailable || (!recovering && streamFailed)) return;
      lastSync = Date.now();
      const revision = ++serial;
      try {
        const value = await call(transport, 'status', address);
        if (closed || serial !== revision) return;
        const finished = current.running && !value.running;
        report(value);
        if (value.contextUsage) setUsage(value.contextUsage);
        if (finished && !recovering) {
          setBlocks({});
          void readHistory();
        }
        if ((value.running || value.awaiting) && attach && !watcher && !streamFailed && !suspended) void watch().catch(() => undefined);
        return value;
      } catch (failure) {
        if (closed || serial !== revision) return;
        if (attach && !streamFailed) failed(errorText(failure));
        else showError(failure);
      }
    }

    function stopped() {
      dispatchTools({ type: 'turn-end' });
      setPaused(true);
      suspended = true;
      if (watcher) {
        void call(transport, 'unwatch', { key, watch: watcher.token }).catch(() => undefined);
        watcher = undefined;
        setReady(false);
      }
    }

    function receive({ watch: token, event }: EventPacket) {
      if (closed || token !== watcher?.token) return;
      switch (event.type) {
        case 'connected':
          connectedAt = Date.now();
          streamFailed = false;
          setStreamError('');
          if (event.running) {
            dispatchTools({ type: 'stream-running' });
            ++serial;
            report({ ...current, running: true });
            // Joining a turn already running: its start and the rows recorded since the last read (a wake-up's notice
            // row, finished replies) reached no live event of this watch, as on `started`.
            void readHistory();
          } else if (retryInFlight) void sync(false, true);
          setReady(true);
          setDialogs([]);
          // The workstation replays the running background work after this.
          setTasks([]);
          watcher.resolve();
          break;
        case 'background': {
          const { task } = event;
          setTasks(items => [...items.filter(item => item.taskId !== task.taskId), ...task.status === 'running' ? [task] : []]);
          setDetail(open => open?.taskId === task.taskId ? task : open);
          break;
        }
        case 'dialog':
          setDialogs(items => [...items.filter(item => item.dialog.id !== event.dialog.id), { dialog: event.dialog, watch: token, attempted: event.attempted }]);
          void sync(false);
          break;
        case 'dialog-closed':
          setDialogs(items => items.filter(item => item.dialog.id !== event.id));
          void sync(false);
          break;
        case 'compaction-end':
          setStopPending(false);
          setStopOverdue(false);
          if (event.aborted) stopped();
          void sync(false);
          break;
        case 'started':
          setTurnFailed(false);
          dispatchTools({ type: 'turn-start' });
          ++serial;
          report({ running: true, awaiting: false });
          void sync(false);
          // A turn that background work woke starts with its notice row (store.ts), which no live event carries.
          void readHistory();
          break;
        case 'snapshot': setBlocks(event.blocks); break;
        case 'delta':
          setBlocks(parts => ({ ...parts, [event.index]: (parts[event.index] ?? '') + event.text }));
          break;
        case 'text-end': setBlocks(parts => ({ ...parts, [event.index]: event.text })); break;
        case 'message':
          if (event.message.role === 'assistant') setBlocks({});
          arrivals.current.set(event.message, ++arrival.current);
          setLive(messages => [...messages, event.message]);
          break;
        case 'tool': {
          const seq = ++arrival.current;
          dispatchTools(event.phase === 'start' ? { ...event, seenAt: Date.now(), seq } : { ...event, seq });
          break;
        }
        case 'queue':
          setQueue({ steeringCount: event.steeringCount, followUpCount: event.followUpCount, steering: event.steering ?? [], followUp: event.followUp ?? [] });
          break;
        case 'usage': setUsage(event.usage); break;
        case 'settled':
          setQueue(emptyQueue);
          dispatchTools({ type: 'turn-end' });
          setStopPending(false);
          setStopOverdue(false);
          setDialogs([]);
          if (event.aborted) stopped();
          setBlocks({});
          void sync(false);
          void readHistory();
          notify.current();
          break;
        case 'notice':
          setError(event.text);
          if (current.running) setTurnFailed(true);
          break;
        case 'lost': failed(event.text); break;
      }
    }

    const unsubscribe = transport.onEvent(receive);
    document.addEventListener('visibilitychange', scheduleRecovery);
    void readHistory().then(() => sync());
    const timer = setInterval(() => {
      if (Date.now() - lastSync >= (current.running ? 2_500 : 30_000)) void sync();
    }, 2_500);

    api.current = {
      async send(text, images, delivery, editOf) {
        await watch();
        if (closed || !watcher) throw new Error('会话已切换或断开。');
        if (current.awaiting || current.running !== Boolean(delivery)) throw new Error('会话状态已变化，请核对后重试。');
        // 「从此处编辑」 shows the session as it continues; a refused send puts the replaced messages back.
        const before = historyView;
        if (editOf !== undefined) {
          ++historyRead;
          historyView = historyBefore(historyView, editOf);
          setHistory(historyView);
          setLive([]);
        }
        try { await call(transport, 'send', { ...address, watch: watcher.token, text, images, delivery, editOf }); }
        catch (failure) {
          if (editOf !== undefined && !closed && !(failure instanceof CommandOutcomeUnknown)) {
            historyView = before;
            setHistory(before);
            // Messages of the last turn not yet in that view come back with the workstation's history.
            void readHistory();
          }
          throw failure;
        } finally { if (!closed) void sync(false); }
      },
      async stop() {
        try { return await call(transport, 'stop', address); }
        finally { if (!closed) void sync(false); }
      },
      async resume() {
        if (closed) return;
        await watch();
        if (closed || !watcher) throw new Error('会话已切换或断开。');
        try { await call(transport, 'resume', { ...address, watch: watcher.token }); }
        finally { if (!closed) void sync(false); }
      },
      async refresh() {
        setError('');
        retryIndex = outageFailures = 0;
        if (streamFailed) return (await recover()) === true;
        const loaded = await readHistory();
        return Boolean(await sync()) && loaded;
      },
      async older() {
        const before = historyView.before;
        if (pagePending || !historyView.hasMore || !before) return;
        const revision = historyRead;
        pagePending = true;
        setPaging(true);
        setError('');
        try {
          const page = await call(transport, 'history', { ...address, before });
          if (closed || revision !== historyRead) return;
          const existingIds = new Set(historyView.entryIds);
          if (page.entryIds.some(id => existingIds.has(id))) throw new Error('历史分页与当前会话不一致，请刷新历史。');
          const el = thread.current;
          if (el) beforePrepend.current = { height: el.scrollHeight, top: el.scrollTop };
          paged = true;
          historyView = {
            ...page,
            entryIds: [...page.entryIds, ...historyView.entryIds],
            messages: [...page.messages, ...historyView.messages],
            tools: [...page.tools, ...historyView.tools],
            notices: [...page.notices ?? [], ...historyView.notices ?? []],
          };
          setHistory(historyView);
        } catch (failure) {
          showError(failure);
        } finally {
          pagePending = false;
          if (!closed) setPaging(false);
        }
      },
      async answer(request, answer) {
        await call(transport, 'answer', { ...address, watch: request.watch, requestId: request.dialog.id, answer });
      },
    };
    return () => {
      closed = true;
      clearInterval(timer);
      clearTimeout(retryTimer);
      document.removeEventListener('visibilitychange', scheduleRecovery);
      unsubscribe();
      api.current = null;
      if (watcher) {
        watcher.reject(new Error('会话已切换。'));
        void call(transport, 'unwatch', { key, watch: watcher.token }).catch(() => undefined);
      }
    };
  }, [transport, key, id, unavailable, session.harness, reply]);

  const sessionOptions = useSessionOptions(transport, key, id, `${session.harness}\n${session.cwd}`,
    !unavailable && !session.archived, leaseKnown, status.running);
  // With no model to start the runtime with, a send could only fail; the hint under the composer says why.
  const { noModels } = sessionOptions;
  // Model names come from the catalog only once a menu has read it; until then a reply shows its model ID.
  const catalogModels = sessionOptions.value?.catalog?.models ?? [];
  // A reply still streaming has no model of its own yet: the runtime's is the one writing it.
  const runtimeModel = sessionOptions.value?.runtime.model;
  const permissions = useSessionPermissions(id, !unavailable && !session.archived, status.running);
  const canSubmit = !unavailable && !session.archived && !loading && !status.awaiting && !sending && !attaching && !stopping &&
    !stopPending && !resuming && !retrying && !streamError && !sessionOptions.saving && sendUnknown !== 'check';
  const canSend = canSubmit && !status.running;
  const canFork = canSend && leaseKnown && !dialogs.length;
  const canDeliver = canSubmit && status.running;
  const hasDraft = Boolean(draft.trim() || attachments.length || references.length);
  async function submit(delivery?: DeliveryMode) {
    if (!(delivery ? canDeliver : canSend && !noModels && !switching) || !hasDraft || !api.current || sessionOptions.savingRef.current) return;
    const sent = { draft, attachments, references, editing: delivery ? undefined : editing };
    const text = composeMessage(draft, attachments, references);
    if (text.length > messageLimit) {
      setError('消息超过 100,000 字符，请缩短草稿或移除记忆引用。');
      return;
    }
    const images: ImageAttachment[] = attachments.flatMap(item => item.kind === 'image' ? [item.image] : []);
    follow.current = true;
    updateComposer(current => ({ ...current, sending: true }));
    setError('');
    setPaused(false);
    try {
      await api.current.send(text, images, delivery, sent.editing);
      if (delivery) toast(delivery === 'steer' ? '已接收引导' : '已接收后续消息');
      updateComposer(current => ({
        ...current,
        draft: current.draft === sent.draft ? '' : current.draft,
        attachments: current.attachments === sent.attachments ? [] : current.attachments,
        references: current.references === sent.references ? [] : current.references,
        editing: current.editing === sent.editing ? undefined : current.editing,
        sendUnknown: null,
      }));
    } catch (failure) {
      // An edit's outcome is read back from the history: the staged edit ends either way.
      if (failure instanceof CommandOutcomeUnknown) updateComposer(current => ({ ...current, sendUnknown: 'check', editing: undefined }));
      else setError(errorText(failure));
    } finally { updateComposer(current => ({ ...current, sending: false })); }
  }

  /** 「从此处编辑」: the message's text goes into the composer; sending it continues the session from before the message. */
  function editFrom(message: Message) {
    if (!message.entryId) return;
    const entryId = message.entryId;
    updateComposer(current => ({ ...current, draft: message.text, editing: entryId }));
    setError('');
    input.current?.focus({ preventScroll: true });
  }

  function cancelEdit() {
    updateComposer(current => current.editing ? { ...current, editing: undefined } : current);
  }

  async function addAttachments(files: File[]) {
    if (session.archived || !files.length) return;
    if (adding.current || attaching || sending) {
      setError(sending ? '正在发送，文件未加入，请稍后再添加。' : '正在添加附件，文件未加入，请稍后再添加。');
      return;
    }
    try { checkAttachmentLimits(attachments, files); }
    catch (failure) {
      setError(errorText(failure));
      return;
    }
    adding.current = true;
    updateComposer(current => ({ ...current, attaching: true }));
    setError('');
    try {
      const added = await prepareAttachments(files, file => uploadSessionFile(id, file));
      updateComposer(current => ({ ...current, attachments: [...current.attachments, ...added] }));
    } catch (failure) { setError(errorText(failure)); }
    finally {
      adding.current = false;
      updateComposer(current => ({ ...current, attaching: false }));
    }
  }

  async function stop() {
    if (!api.current || stopping || stopPending) return;
    setStopping(true);
    setStopPending(true);
    setStopOverdue(false);
    setError('');
    try {
      if (await api.current.stop() === 'idle') setStopPending(false);
    } catch (failure) {
      setStopPending(false);
      setError(errorText(failure));
    } finally { setStopping(false); }
  }

  async function resume() {
    if (!api.current || resuming || sessionOptions.savingRef.current) return;
    setResuming(true);
    setError('');
    try {
      await api.current.resume();
      setResumeFailed(false);
      setPaused(false);
      void sessionOptions.refresh();
      permissions.refresh();
    } catch (failure) {
      setResumeFailed(true);
      setError(errorText(failure));
    } finally { setResuming(false); }
  }

  async function refresh() {
    if (await api.current?.refresh()) {
      updateComposer(current => current.sendUnknown === 'check' ? { ...current, sendUnknown: 'review' } : current);
      void sessionOptions.refresh();
    }
  }

  // The history refreshes by pulling past its top (wheel, trackpad or touch), as the session list does, or by a lost
  // stream's 「重试」. Not while a message is being sent: an edit's view continues from before the message until the turn settles.
  const canRefresh = !loading && !retrying && !refreshing && !paging && !sending;
  function refreshHistory() {
    setRefreshing(true);
    void refresh().finally(() => setRefreshing(false));
  }
  const historyPull = usePullRefresh(canRefresh, refreshHistory);

  // Earlier history loads as the top comes near (pi-web: the sentinel's prefetch, 1.5 viewports ahead).
  useEffect(() => {
    const root = thread.current;
    if (!olderSentinel || !root) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void api.current?.older();
    }, { root, rootMargin: '150% 0px 0px 0px' });
    observer.observe(olderSentinel);
    return () => observer.disconnect();
    // `paging` renews the observer when a page read ends, so a sentinel still in reach asks for the next one.
  }, [olderSentinel, history, paging]);

  async function answer(request: OpenDialog, value: Answer) {
    if (!api.current) throw new Error('会话已切换。');
    await api.current.answer(request, value);
  }

  const streamed = streaming;
  const messages = [...history.messages, ...live];
  const harness = session.harness === 'pi' ? 'pi' : harnessLabel(session.harness);
  const state = status.awaiting ? '等待权限或输入' : status.running ? '运行中' : sending ? '正在发送…' : paused ? '已暂停' : '空闲';
  const needsConfirmation = status.awaiting && dialogs.some(({ dialog }) => dialog.method === 'confirm');
  // A turn at work with nothing to show yet: no reply streaming and no call of its own running.
  const working = status.running && !status.awaiting && !streamed &&
    !Array.from(tools.current.values()).some(run => run.status === 'running' && !run.ended);
  const tone = unavailable ? undefined : status.awaiting ? 'awaiting' : status.running ? 'running' : undefined;
  const forkPhase = fork?.phase;
  const showStop = status.running || stopping;
  const stopDisabled = stopping || stopPending;
  const stopButton = <button type="button" className="session-command session-stop" aria-label={stopping ? '停止中…' : '停止'}
    title={needsConfirmation ? '停止' : '停止（Esc）'} disabled={stopDisabled} onClick={() => void stop()}><SessionIcon name="stop" /></button>;
  const turns = messages.flatMap((message, index) => message.role === 'user' ? [{ message, index }] : []);
  const queueTotal = queue.steeringCount + queue.followUpCount;
  const queued = [...queue.steering.map(text => ({ label: '引导', text })), ...queue.followUp.map(text => ({ label: '后续消息', text }))];
  const sendShortcut = sendKey === 'modifier' ? 'Ctrl/⌘+Enter' : 'Enter';
  const sendKeys = sendKey === 'modifier' ? 'Control+Enter Meta+Enter' : 'Enter';
  // Pi queues a follow-up (adapters/pi.ts deliver); Claude has no native follow-up (adapters/claude.ts deliver).
  const followUpKeys = session.harness === 'pi' ? 'Alt+Enter' : undefined;
  const place = location ? `${location.project || '普通对话'} · ${location.workstation}` : session.cwd || harness;
  // Before the first message the Harness can still change: the conversation then starts in a session of the other one.
  const unstarted = !loading && !history.hasMore && !messages.length && !streamed && !status.running && !status.awaiting && !sending &&
    !sendUnknown;
  // While the chip moves this tab to another Harness, a send would start the session being left (and deleted).
  const switching = unstarted && Boolean(harnessChoice?.busy);
  const actions = <div className="session-send-group">
    <div className="session-actions">
      {/* Only while a turn runs (owner 2026-12-03, pi-web ChatInput): Pi takes both, Claude a steer only (adapters/claude.ts). */}
      {!session.archived && status.running && !status.awaiting && <>
        <button type="button" className="session-turn session-steer" title={`在当前回复及其工具调用完成后送达（${sendShortcut}）`}
          aria-keyshortcuts={sendKeys} disabled={!canDeliver || !hasDraft} onClick={() => void submit('steer')}>引导</button>
        <button type="button" className="session-turn session-followup" aria-keyshortcuts={followUpKeys}
          title={followUpKeys ? '在 Agent 完成后排队此消息（Alt+Enter）' : `${harness} 不支持后续消息；可用「引导」在当前回复后送达`}
          disabled={!followUpKeys || !canDeliver || !hasDraft} onClick={() => void submit('followUp')}>后续消息</button>
      </>}
      {needsConfirmation && !session.archived
        ? <button type="button" className="primary session-command session-send" aria-label="发送" disabled><SessionIcon name="send" /></button>
        : showStop ? stopButton
        : !session.archived && (sendUnknown === 'review'
          ? <button type="submit" className="primary" disabled={!canSend || !hasDraft || noModels}>再次发送</button>
          : <button type="submit" className="primary session-command session-send" aria-label="发送" title={`发送（${sendShortcut}）`}
            aria-keyshortcuts={sendKeys} disabled={!canSend || !hasDraft || noModels || switching}><SessionIcon name="send" /></button>)}
      {!session.archived && !showStop && !needsConfirmation && (paused || resumeFailed) && <button type="button"
        className="session-plain session-resume" title="重新连接运行时并回到空闲"
        disabled={loading || retrying || resuming || sending || status.awaiting || sessionOptions.saving}
        onClick={() => void resume()}><SessionIcon name="refresh" />{resuming ? '恢复中…' : '恢复'}</button>}
    </div>
  </div>;

  const actionsLocked = !canFork || forkPhase === 'submitting';
  const composerOpen = !unavailable && (!session.archived || status.running);
  // The box holds only the textarea and 发送/停止 (with 引导 / 后续消息 while a turn runs); 添加附件, the pickers and the
  // context use sit in the row under it, the place and the state above it.
  const textarea = <textarea ref={input} aria-label="消息" rows={1} value={draft} onChange={event => {
    const text = event.target.value;
    updateComposer(current => ({ ...current, draft: text }));
  }} onPaste={event => {
    const files = pastedFiles(event.clipboardData);
    if (!files.length) return;
    if (!event.clipboardData.getData('text/plain')) event.preventDefault();
    void addAttachments(files);
  }} onKeyDown={event => {
    // Never send while an input method is still composing text.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const modifier = event.ctrlKey || event.metaKey;
    const followUp = event.altKey && !modifier;
    if (followUp ? !status.running || session.harness !== 'pi' : event.altKey || modifier !== (sendKey === 'modifier')) return;
    event.preventDefault();
    if (event.repeat || sendUnknown === 'review') return;
    void submit(status.running ? (followUp ? 'followUp' : 'steer') : undefined);
  }} placeholder={status.running && !status.awaiting
    ? session.harness === 'pi' ? '输入消息以引导或排队…' : '输入消息以引导…'
    : `给 ${harness} 发消息…`} maxLength={messageLimit} />;

  // The rows' actions stay the same functions across renders, so a finished row renders again only when it changes.
  const latestActions = useRef({ editFrom, cancelEdit, onFork });
  useLayoutEffect(() => { latestActions.current = { editFrom, cancelEdit, onFork }; });
  const [messageActions] = useState<MessageActions>(() => ({
    edit: message => latestActions.current.editFrom(message),
    cancelEdit: () => latestActions.current.cancelEdit(),
    fork: entryId => {
      const start = latestActions.current.onFork;
      if (!start) return;
      setError('');
      start(entryId).catch(failure => setError(errorText(failure)));
    },
  }));

  function renderMessage(message: Message, index: number, { switched, final }: MessageLook) {
    const key = messageKey(message, index);
    const entryId = message.entryId;
    const user = message.role === 'user' && entryId !== undefined && !unavailable && !session.archived;
    const switchedTo = switched && message.model ? modelDisplay(catalogModels, { id: message.model, provider: message.provider }) : undefined;
    return <MessageRow key={key} value={message} messageKey={key} sessionId={id}
      switchedName={switchedTo?.name} switchedTitle={switchedTo?.title}
      targetId={message.role === 'user' ? `${turnPrefix}-${key}` : undefined} selected={turnTarget === key} onError={setError}
      final={final} actions={messageActions}
      edit={user ? editing === entryId ? 'editing' : actionsLocked || sending ? 'locked' : 'ready' : undefined}
      fork={user && onFork ? fork?.phase === 'submitting' && fork.entryId === entryId ? 'busy' : actionsLocked || fork ? 'locked' : 'ready'
        : undefined} />;
  }

  /** A turn's head (design panes.js <strong>${harness}</strong>), with its model: 「pi · glm-5.3」. */
  function renderHead(model?: ModelRef) {
    const shown = model && modelDisplay(catalogModels, model);
    return <div className="session-turn-head">
      <span className="session-avatar" aria-hidden="true"><SessionIcon name="spark" /></span>
      <h2>{harness}{shown && <span className="session-model-name" title={shown.title}> · {shown.name}</span>}</h2>
    </div>;
  }

  function jumpToTurn(key: string, targetId: string) {
    const target = document.getElementById(targetId);
    setTurnTarget(key);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest' });
    if (thread.current) follow.current = thread.current.scrollHeight - thread.current.scrollTop - thread.current.clientHeight < 80;
  }

  // From the running list: the card's fold opens on this render, then the card opens and comes into view.
  useEffect(() => {
    if (!reveal) return;
    const frame = requestAnimationFrame(() => {
      setReveal(undefined);
      const card = thread.current?.querySelector<HTMLDetailsElement>(`details[data-tool-key="${CSS.escape(reveal.key)}"]`);
      if (!card) return;
      card.open = true;
      card.scrollIntoView({ block: 'nearest' });
      card.querySelector('summary')?.focus({ preventScroll: true });
      if (thread.current) follow.current = thread.current.scrollHeight - thread.current.scrollTop - thread.current.clientHeight < 80;
    });
    return () => cancelAnimationFrame(frame);
  }, [reveal]);

  function removeReference(reference: string) {
    updateComposer(current => ({ ...current, references: current.references.filter(item => item.id !== reference) }));
    input.current?.focus({ preventScroll: true });
  }

  return <main className="session-view" aria-label="当前会话" data-rail={turns.length > 0 || undefined}>
    <h1 className="session-sr-only">{session.title}</h1>
    <div className="session-transcript-frame">
      <section ref={thread} className="session-thread" aria-label="会话历史" {...historyPull.handlers} onScroll={event => {
        const el = event.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        if (loading || restoring.current) return;
        cancelAnimationFrame(savePosition.current);
        savePosition.current = requestAnimationFrame(() => readingPositions.set(positionKey, readPosition(el, follow.current)));
      }} onKeyDown={event => {
        // Esc from a focused turn target returns to its marker in the rail.
        const target = event.target;
        if (event.key !== 'Escape' || !(target instanceof HTMLElement) || !target.id || !target.matches('.session-message')) return;
        const marker = rail.current?.querySelector<HTMLButtonElement>(`button[aria-controls="${CSS.escape(target.id)}"]`);
        if (!marker) return;
        event.preventDefault();
        marker.focus();
      }}>
        <div className="shell-pull" aria-hidden="true" data-refreshing={refreshing || undefined}
          style={{ '--pull': refreshing ? 1 : historyPull.pull } as CSSProperties}>
          <span className="shell-pull-bar" /><small>{refreshing ? '正在刷新…' : '继续下拉刷新'}</small>
        </div>
        <span className="session-sr-only" role="status">{refreshing ? '正在刷新历史' : ''}</span>
        <div className="session-transcript">
          {history.hasMore && (history.before
            ? <button ref={setOlderSentinel} className="session-plain session-older" type="button" disabled={paging}
              onClick={() => void api.current?.older()}>{paging ? '正在读取更早记录…' : '加载更早记录'}</button>
            : <p className="history-note">仅显示最近历史，更早记录暂不可见。</p>)}
          {loading ? <p className="history-note" role="status">正在读取历史…</p>
            : !messages.length && !streamed && (history.tools.length || history.hasMore
              ? <p className="history-note">暂无文本消息</p>
              : <p className="session-empty-note">开启一段新对话。</p>)}
          <WorktreeActionsContext.Provider value={worktreeActions}>
          <SessionTools runs={tools} history={history} live={live} arrivals={arrivals.current} renderMessage={renderMessage} renderHead={renderHead}
            streamed={streamed ? <StreamingMessage key="streamed" reply={reply} sessionId={id} onError={setError} onGrow={followReply} />
              : undefined}
            runtimeModel={runtimeModel} working={working}
            running={status.running || Boolean(streamed)} interrupted={paused || turnFailed} foldKey={positionKey} reveal={reveal?.key} />
          </WorktreeActionsContext.Provider>
        </div>
      </section>
      {turns.length > 0 && <nav ref={rail} className="session-turn-rail" aria-label="会话轮次" onKeyDown={event => {
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        const markers = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
        const index = markers.indexOf(event.target as HTMLButtonElement);
        if (index < 0) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? markers.length - 1
          : Math.max(0, Math.min(markers.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
        markers[next].focus();
      }}>
        <ol>{turns.map(({ message, index }, turn) => {
          const key = messageKey(message, index);
          const targetId = `${turnPrefix}-${key}`;
          const preview = excerpt(sentAttachments(message.text).text, 72);
          const label = `第 ${turn + 1} 轮${preview ? `：${preview}` : ''}`;
          return <li key={key}><button type="button" aria-label={label} title={label} aria-controls={targetId}
            aria-current={turnTarget === key ? 'location' : undefined} onClick={() => jumpToTurn(key, targetId)} /></li>;
        })}</ol>
      </nav>}
    </div>
    <div className="session-dock"><div className="session-dock-column">
      <div className="session-notices">
        <SessionRunningList items={runningWork(tools, history.tools, tasks)} onOpen={key => setReveal({ key })}
          onDetail={taskId => setDetail(tasks.find(task => task.taskId === taskId))} />
        {status.running && queueTotal > 0 && <div className="session-queue" role="status">
          <strong>等待投递 {queueTotal} 条</strong>
          <p>{[queue.steeringCount ? `引导 · ${queue.steeringCount}` : '', queue.followUpCount ? `后续消息 · ${queue.followUpCount}` : ''].filter(Boolean).join('　')}</p>
          {queued.length > 0 && <ol aria-label="等待投递的消息">{queued.map((item, index) =>
            <li key={index} title={item.text}>{item.label} · {item.text.split('\n')[0]}</li>)}</ol>}
        </div>}
        {error && <p className="session-notice" role="alert">{error}</p>}
        {sessionOptions.error && <p className="session-notice" role="alert">{sessionOptions.error}</p>}
        {retrying && <p className="session-notice" role="status">连接已断开，正在重连…</p>}
        {streamError && !retrying && <ErrorDetail className="session-notice" detail={streamError}>连接已断开。
          <button type="button" className="session-link" disabled={!canRefresh} onClick={refreshHistory}>重试</button></ErrorDetail>}
        {forkPhase === 'submitting' && <p className="session-notice" role="status">正在创建新会话…</p>}
        {forkPhase === 'unknown' && <div className="session-notice session-notice-action" role="alert">{forkUnknownText}
          {onForgetFork && <button type="button" className="session-link" onClick={onForgetFork}>已核对</button>}</div>}
        {editing && !session.archived && <div className="session-notice session-notice-action" role="status">从此处编辑：发送后替换这条消息及之后的对话。
          <button type="button" className="session-link" disabled={sending} onClick={cancelEdit}>取消编辑</button></div>}
        {sendUnknown === 'check' && <p className="session-notice" role="alert">发送结果未知，草稿已保留，下拉刷新历史核对。</p>}
        {sendUnknown === 'review' && <p className="session-notice" role="status">请先核对历史，确认上一条未送达再重发。</p>}
        {stopPending && status.running && <p className="session-notice" role="status">已发起停止，等待主机确认。</p>}
        {stopOverdue && status.running && <p className="session-notice" role="status">主机尚未确认停止，会话仍在运行。</p>}
        {dialogs.map(request => <DialogCard key={`${request.watch}:${request.dialog.id}`} request={request} onAnswer={value => answer(request, value)} />)}
        {status.awaiting && !dialogs.length && <p className="session-notice" role="status">正在等待输入请求；未显示时可在此停止。</p>}
        {unavailable && <p className="muted">{unavailable}</p>}
        {session.archived && (readOnly ? <div className="session-notice session-notice-action" role="note">
          工作空间「{readOnly.workspace}」已删除，此会话只读：可以查看、复制消息，或另起新会话继续。
          {readOnly.onContinue && <button type="button" className="session-link" disabled={loading}
            onClick={() => readOnly.onContinue!(continuation(session, readOnly.workspace, messages))}>另起新会话继续</button>}
        </div> : <p className="muted">已归档会话不可发送消息。</p>)}
      </div>
      <div className="session-meta">
        <span className="session-location">
          <SessionIcon name="computer" />
          <span title={session.cwd || place}>{place}</span>
          <span className="session-sr-only">{ready ? '实时事件已连接' : '主机 API'}</span>
        </span>
        <span className="session-state" data-tone={tone} role="status">{unavailable ? '只读' : needsConfirmation ? '待你确认' : state}</span>
        {needsConfirmation && showStop && !session.archived && stopButton}
        <button className="session-plain" type="button" aria-expanded={summaryOpen} aria-controls={summaryId}
          onClick={() => setSummaryOpen(open => !open)}>{summaryOpen ? '收起总结' : '总结'}</button>
      </div>
      <SessionSummary id={summaryId} open={summaryOpen} messages={messages} history={history} cwd={session.cwd} location={location} />
      {composerOpen && <form className="session-composer" data-running={status.running && !needsConfirmation || undefined}
        data-harness={session.harness}
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void submit(status.running ? 'steer' : undefined);
        }} onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === 'Escape' && status.running && !stopDisabled && !status.awaiting && !dialogs.length) {
            event.preventDefault();
            void stop();
          }
        }}>
        {session.archived ? <div className="session-composer-box"><div className="session-input-row">{actions}</div></div> : <>
          <SessionAttachments value={attachments} disabled={sending || attaching} busy={attaching}
            onAdd={files => void addAttachments(files)}
            onRemove={index => updateComposer(current => ({ ...current, attachments: current.attachments.filter((_, position) => position !== index) }))}
            field={textarea} actions={actions} tools={<>
              <SessionModelControls options={sessionOptions} harness={harness} onManageConnections={onManageConnections}
                harnessChoice={unstarted ? harnessChoice : undefined}
                disabled={!canFork || forkPhase === 'submitting' || Boolean(sessionOptions.value?.locked)} />
              <SessionPermissionPicker permissions={permissions} harness={harness} running={status.running}
                blocked={!canFork || forkPhase === 'submitting'} />
              <ContextMeter usage={usage} harness={session.harness} />
            </>}>
            {references.length > 0 && <ul className="session-references" aria-label="已附上的记忆">
              {references.map(item => <li key={item.id} title={item.truncated ? '正文超过 100,000 字符，只附上开头部分。' : undefined}>
                <button type="button" aria-label={`移除记忆引用 ${item.title}`} title="移除记忆引用" disabled={sending}
                  onClick={() => removeReference(item.id)}><SessionIcon name="close" /></button>
                <span>已附上记忆 · {item.title}{item.truncated && '（正文已截断）'}</span>
              </li>)}
            </ul>}
          </SessionAttachments>
        </>}
      </form>}
      {noModels && <p className="session-composer-hint" role="status">暂无可用模型。
        {onManageConnections && <button type="button" className="session-link" onClick={onManageConnections}>管理连接</button>}</p>}
    </div></div>
    {detail && <SessionRunningDetail key={detail.taskId} transport={transport} connectionKey={key} sessionId={id} task={detail}
      args={detail.toolKey ? (tools.current.get(detail.toolKey) ?? tools.previous.find(run => run.key === detail.toolKey)
        ?? history.tools.find(tool => tool.key === detail.toolKey))?.args : undefined}
      onClose={() => setDetail(undefined)} onOpenCard={card => { setDetail(undefined); setReveal({ key: card }); }} />}
  </main>;
}

function readPosition(el: HTMLElement, follow: boolean): ReadingPosition {
  if (follow) return { follow, top: el.scrollTop };
  const top = el.getBoundingClientRect().top;
  const items = el.querySelectorAll<HTMLElement>('[data-message-key]');
  // Binary search for the first message that is still visible at the top edge.
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (items[middle].getBoundingClientRect().bottom <= top) low = middle + 1;
    else high = middle;
  }
  const item = items[low];
  return { follow, top: el.scrollTop, anchor: item ? { key: item.dataset.messageKey!, offset: item.getBoundingClientRect().top - top } : undefined };
}

const permissionLabels = { confirm: '按需确认', workspace: '项目内授权', 'read-only': '只读' } as const;
type PermissionProfile = keyof typeof permissionLabels;
// A restricted profile offers only the workspace file tools: no terminal commands, network or files outside the project.
const permissionDescriptions: Record<PermissionProfile, string> = {
  confirm: '只能访问项目文件，修改需逐项确认；不能运行命令或联网。',
  workspace: '只能访问项目文件，可直接修改；不能运行命令或联网。',
  'read-only': '只能读取项目文件；不能修改、运行命令或联网。',
};
/**
 * What a session without a profile runs with: the Pi and Claude native defaults run terminal commands unconfirmed and
 * load skills. `harness` is the session view's value: `pi`, else the harness label.
 */
const nativeDescription = (harness: string) => {
  const name = harness === 'pi' ? 'Pi' : harness === harnessLabel('claude') ? 'Claude' : undefined;
  return name ? `下次启动按 ${name} 原生默认：可直接运行命令并加载技能。` : '下次启动由原生运行时决定权限。';
};
type PermissionFacts = {
  requested?: PermissionProfile;
  active?: PermissionProfile;
  available: PermissionProfile[];
  reason?: string;
};

function isPermissionProfile(value: unknown): value is PermissionProfile {
  return typeof value === 'string' && Object.hasOwn(permissionLabels, value);
}

async function readPermissions(path: string, signal: AbortSignal, profile?: PermissionProfile | null): Promise<PermissionFacts> {
  const response = await fetchWithLogin(path, {
    credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal, timeoutMs: 8_000,
    ...(profile !== undefined ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ profile }) } : {}),
  });
  const body: unknown = await response.json().catch(() => null);
  const result = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const reason = typeof result.reason === 'string' ? result.reason.trim() || undefined : undefined;
  if (!response.ok || !Array.isArray(result.available)) {
    throw new Error(reason ?? '主机未返回权限档状态。');
  }
  return {
    requested: isPermissionProfile(result.requested) ? result.requested : undefined,
    active: isPermissionProfile(result.active) ? result.active : undefined,
    available: [...new Set(result.available.filter(isPermissionProfile))],
    reason,
  };
}

/** The session's permission profile; read while `enabled` (a session that can still run). */
function useSessionPermissions(id: string, enabled: boolean, running: boolean) {
  const path = enabled ? `/api/sessions/${encodeURIComponent(id)}/permissions` : undefined;
  const [value, setValue] = useState<PermissionFacts>();
  const [readable, setReadable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [readRequest, refresh] = useReducer((request: number) => request + 1, 0);
  const write = useRef<AbortController | null>(null);
  const readAfterWrite = useRef(false);
  const revision = useRef(0);

  useEffect(() => () => { write.current?.abort(); }, [path]);
  useEffect(() => {
    if (!path) return;
    if (write.current) {
      readAfterWrite.current = true;
      return;
    }
    const read = new AbortController();
    const version = revision.current;
    const isCurrent = () => !read.signal.aborted && revision.current === version;
    setReadable(false);
    void readPermissions(path, read.signal).then(next => {
      if (!isCurrent()) return;
      setValue(next);
      setReadable(true);
    }, () => { if (isCurrent()) setReadable(false); });
    return () => read.abort();
  }, [path, running, readRequest]);

  async function change(profile: PermissionProfile | null) {
    if (!path || running || write.current || !readable || !value) return;
    if (profile === null ? !value.requested : !value.available.includes(profile)) return;
    const request = new AbortController();
    write.current = request;
    revision.current++;
    setSaving(true);
    try {
      const next = await readPermissions(path, request.signal, profile);
      if (request.signal.aborted) return;
      setValue(next);
      const text = profile === null && !next.requested ? '下次启动使用原生默认权限'
        : profile && next.requested === profile ? `已请求「${permissionLabels[profile]}」` : '权限档已更新';
      toast(next.reason ? `${text}：${next.reason}` : text);
    } catch (failure) {
      if (request.signal.aborted) return;
      const detail = failure instanceof Error && failure.name === 'Error' ? `：${failure.message}` : '';
      toast(`权限档未更改${detail}`, { tone: 'error' });
    } finally {
      if (write.current === request) write.current = null;
      if (!request.signal.aborted) {
        setSaving(false);
        if (readAfterWrite.current) {
          readAfterWrite.current = false;
          refresh();
        }
      }
    }
  }

  return { value: path ? value : undefined, readable: Boolean(path) && readable, saving, change, refresh };
}

type SessionPermissions = ReturnType<typeof useSessionPermissions>;

function SessionPermissionPicker({ permissions, harness, running, blocked }: {
  permissions: SessionPermissions; harness: string; running: boolean; blocked: boolean;
}) {
  const { value, readable, saving, change } = permissions;
  const [open, setOpen] = useState(false);
  const chip = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const title = `${harness} · 会话权限`;
  const displayed = value?.requested ?? value?.active;
  const caption = displayed ? permissionLabels[displayed] : '权限档 —';
  // A requested profile the workstation no longer offers can still be cleared from the menu.
  const stale = Boolean(value?.requested && !value.available.includes(value.requested));
  const hasMenu = Boolean(value?.available.length) || stale;
  const disabled = blocked || running || saving || !readable || !hasMenu;
  const expanded = open && !disabled;
  const activeFact = value?.active && value.active !== value.requested ? `；当前生效 ${permissionLabels[value.active]}` : '';
  const hint = !value ? '主机未报告会话权限档' : running ? '运行中，停止或完成后可调整权限档'
    : saving ? '正在请求权限档…' : !readable || !hasMenu ? '主机未报告可选权限档'
      : `会话权限，当前为${caption}${activeFact}${value.reason ? `；${value.reason}` : ''}`;

  useLayoutEffect(() => {
    const popup = menu.current;
    const anchor = chip.current;
    const pane = anchor?.closest('.session-view');
    if (!expanded || !popup || !anchor || !pane) return;
    // As wide as its rows, up to 320px and the pane (desktop-surfaces.css .composer-choice-menu).
    const place = () => {
      const bounds = pane.getBoundingClientRect();
      const button = anchor.getBoundingClientRect();
      const left = Math.max(0, bounds.left) + 8;
      const right = Math.min(window.innerWidth, bounds.right) - 8;
      popup.style.maxWidth = `${Math.max(0, Math.min(320, right - left))}px`;
      popup.style.bottom = `${window.innerHeight - button.top + 7}px`;
      popup.style.maxHeight = `${Math.max(0, Math.min(260, button.top - Math.max(0, bounds.top) - 14))}px`;
      popup.style.left = `${Math.max(left, Math.min(button.left, right - popup.offsetWidth))}px`;
    };
    popup.showPopover();
    place();
    (popup.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? popup.querySelector('button'))?.focus({ preventScroll: true });
    const resize = new ResizeObserver(place);
    resize.observe(pane);
    resize.observe(anchor);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      resize.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      if (popup.matches(':popover-open')) popup.hidePopover();
    };
  }, [expanded]);

  function close() {
    setOpen(false);
    chip.current?.focus();
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')];
    const selected = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (selected + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }

  return <>
    <button ref={chip} className="session-chip session-permission" type="button" disabled={disabled}
      aria-label={value ? `会话权限，${value.requested ? `已请求 ${permissionLabels[value.requested]}` : '已请求 未报告'}，当前生效 ${value.active ? permissionLabels[value.active] : '未报告'}` : '权限档未报告'}
      aria-haspopup={hasMenu ? 'menu' : undefined} aria-expanded={hasMenu ? expanded : undefined}
      aria-controls={hasMenu ? menuId : undefined} popoverTarget={hasMenu ? menuId : undefined} title={hint}
      onClick={event => { event.preventDefault(); setOpen(!open); }} onKeyDown={event => {
        if (event.key === 'ArrowDown' && !disabled) { event.preventDefault(); setOpen(true); }
      }}><SessionIcon name="shield" /><span>{caption}</span></button>
    {value && hasMenu && <div ref={menu} id={menuId} className="session-permission-menu" popover="auto"
      role="menu" aria-label={title} onToggle={event => { if (event.newState === 'closed') setOpen(false); }} onKeyDown={navigate}
      onBlur={event => { if (event.relatedTarget !== chip.current && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <div className="session-permission-heading" aria-hidden="true">{title}</div>
      {value.reason && <p className="session-permission-note">{value.reason}</p>}
      {value.available.map(profile => <button key={profile} type="button" role="menuitemradio" tabIndex={-1}
        aria-label={`${permissionLabels[profile]}${profile === value.active ? '，当前生效' : ''}`}
        aria-description={permissionDescriptions[profile]} aria-checked={profile === value.requested} onClick={() => {
          close();
          if (!disabled) void change(profile);
        }}>
        <span>{permissionLabels[profile]}{profile === value.active && <em>当前生效</em>}<small>{permissionDescriptions[profile]}</small></span>
        {profile === value.requested && <span aria-hidden="true">✓</span>}
      </button>)}
      {stale && <button type="button" role="menuitem" tabIndex={-1} aria-label="恢复原生默认权限"
        aria-description={nativeDescription(harness)} onClick={() => {
        close();
        if (!disabled) void change(null);
      }}>
        <span>恢复原生默认权限<small>{value.requested && `「${permissionLabels[value.requested]}」不可用。`}{nativeDescription(harness)}</small></span>
      </button>}
    </div>}
  </>;
}

function DialogCard({ request: { dialog, attempted }, onAnswer }: { request: OpenDialog; onAnswer: (value: Answer) => Promise<void> }) {
  const titleId = useId();
  const [text, setText] = useState(dialog.method === 'editor' ? dialog.prefill ?? '' : '');
  const [expired, setExpired] = useState(false);
  const [submission, setSubmission] = useState<'submitting' | 'submitted' | 'unknown' | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (dialog.expiresAt === undefined) return;
    const expiresAt = dialog.expiresAt;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) setExpired(true);
      else timer = setTimeout(check, Math.min(remaining, 2_147_483_647));
    };
    check();
    return () => clearTimeout(timer);
  }, [dialog.expiresAt]);

  async function submit(value: Answer) {
    if (expired || attempted || submission) return;
    setSubmission('submitting');
    setError('');
    try {
      await onAnswer(value);
      setSubmission('submitted');
    } catch (failure) {
      setSubmission(failure instanceof CommandOutcomeUnknown ? 'unknown' : null);
      // Refused (a lost login the page could not renew; the host recorded nothing): the answer can go again, as a
      // work item answer says it (JobAnswer.tsx).
      const reason = errorText(failure).trim();
      setError(failure instanceof WriteRefused ? `已拒绝：${reason}${/[。！？.!?]$/.test(reason) ? '' : '。'}${
        dialog.method === 'input' || dialog.method === 'editor' ? '原文已保留。' : '请重新选择。'}` : errorText(failure));
    }
  }

  return <fieldset className="session-dialog" aria-labelledby={titleId} data-confirm={dialog.method === 'confirm' || undefined} disabled={expired || attempted || submission !== null}>
    <div className="session-dialog-body">
      <SessionIcon name={dialog.method === 'confirm' ? 'shield' : 'prompt'} />
      <div className="session-dialog-content">
        <p className="session-dialog-title" id={titleId}>{dialog.title}</p>
        {dialog.method === 'confirm' && <p>{dialog.message}</p>}
        {dialog.method === 'input' && <input aria-label={dialog.title} placeholder={dialog.placeholder} maxLength={100_000} value={text} onChange={event => setText(event.target.value)} />}
        {dialog.method === 'editor' && <textarea aria-label={dialog.title} maxLength={100_000} value={text} onChange={event => setText(event.target.value)} />}
        <div className="session-actions">
          {dialog.method === 'confirm' ? <>
            <button type="button" className="primary" aria-label="确认" onClick={() => void submit({ confirmed: true })}>允许本次</button>
            <button type="button" onClick={() => void submit({ confirmed: false })}>拒绝</button>
          </> : <>
            {dialog.method === 'select' ? dialog.options.map((option, index) => <button key={index} type="button" onClick={() => void submit({ value: option })}>{option}</button>)
              : <button type="button" className="primary" onClick={() => void submit({ value: text })}>提交答复</button>}
            <button type="button" onClick={() => void submit({ cancelled: true })}>取消答复</button>
          </>}
        </div>
        {expired && <p role="status">请求期限已过。</p>}
        {submission === 'submitted' && <p role="status">已提交答复，等待主机确认。</p>}
        {attempted && <p role="status">此请求已答复过，请查看会话状态。</p>}
        {error && <p role="alert">{error}</p>}
      </div>
    </div>
  </fieldset>;
}

/** The composer's context meter: percent of the window, and used / window tokens; unknown parts read —. */
function contextMeter(usage?: ContextUsage) {
  const { usedTokens, contextWindow } = usage ?? {};
  if (usedTokens === undefined && contextWindow === undefined) return { ratio: 0, percent: '—', tokens: '用量未报告', hint: '主机未报告上下文用量或上限' };
  const ratio = usedTokens !== undefined && contextWindow ? usedTokens / contextWindow : undefined;
  const percent = ratio === undefined ? '—' : ratio > 0 && ratio < .0001 ? '<0.01%' : usagePercent.format(ratio);
  const tokens = `${usedTokens === undefined ? '—' : tokenCount.format(usedTokens)} / ${contextWindow ? tokenCount.format(contextWindow) : '—'}`;
  return { ratio: Math.min(ratio ?? 0, 1), percent, tokens, hint: `上下文用量，${percent}，${tokens} tokens` };
}

/** The usage ring; it opens the usage detail (design: index.html composer-context-meter, lanes/audit-context/plan.md §3). */
function ContextMeter({ usage, harness }: { usage?: ContextUsage; harness: Session['harness'] }) {
  const meter = contextMeter(usage);
  const detailId = useId();
  const detail = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  // Esc closes the detail; it must not reach the composer, where Esc stops a running turn. The popover state is
  // read from the element: its toggle event, and so `open`, can arrive after a quick Esc.
  const keepEscape = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && detail.current?.matches(':popover-open')) event.stopPropagation();
  };
  return <>
    <button type="button" className="session-chip session-context-meter" aria-label={meter.hint} title={`${meter.hint} · 查看详情`}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={detailId} popoverTarget={detailId} onKeyDown={keepEscape}>
      <span className="session-context-ring" style={{ '--context-used': `${meter.ratio * 100}%` } as CSSProperties} aria-hidden="true" />
      <span><strong>{meter.percent}</strong><small>{meter.tokens}</small></span>
    </button>
    <div ref={detail} id={detailId} className="session-context-detail" popover="auto" role="dialog" aria-labelledby={`${detailId}-title`}
      onToggle={event => setOpen(event.newState === 'open')} onKeyDown={keepEscape}>
      <ContextUsageDetail usage={usage} harness={harness} titleId={`${detailId}-title`} />
    </div>
  </>;
}

function excerpt(text: string, limit: number) {
  const characters = Array.from(text.trim().replace(/\s+/g, ' '));
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : characters.join('');
}

/** The draft a new session continues a read-only one with: its title and gist (first and latest request, latest reply). */
function continuation(session: Session, workspace: string, messages: readonly Message[]): string {
  const first = messages.find(message => message.role === 'user' && message.text.trim());
  const latest = messages.findLast(message => message.role === 'user' && message.text.trim());
  const reply = messages.findLast(message => message.role === 'assistant' && message.text.trim());
  return [`继续之前的会话「${session.title}」（工作空间「${workspace}」已删除，原会话只读）。要点：`,
    ...first ? [`起始请求：${excerpt(sentAttachments(first.text).text, 400)}`] : [],
    ...latest && latest !== first ? [`最新请求：${excerpt(sentAttachments(latest.text).text, 400)}`] : [],
    ...reply ? [`最近回复：${excerpt(reply.text, 800)}`] : [], ''].join('\n');
}

function SessionSummary({ id, open, messages, history, cwd, location }: {
  id: string; open: boolean; messages: Message[]; history: History; cwd: string; location?: SessionLocation;
}) {
  if (!open) return <section id={id} hidden />;
  const firstPrompt = messages.find(message => message.role === 'user' && message.text.trim());
  const latestPrompt = messages.findLast(message => message.role === 'user' && message.text.trim());
  const latestReply = messages.findLast(message => message.role === 'assistant' && message.text.trim());
  // Tools recorded after the latest prompt; a prompt not yet in history has none recorded.
  const positions = new Map(history.entryIds.map((entry, index) => [entry, index]));
  const after = !latestPrompt ? -1 : latestPrompt.entryId === undefined ? Infinity : positions.get(latestPrompt.entryId) ?? Infinity;
  const recentTools = [...new Set(history.tools.filter(tool => (positions.get(tool.entryId) ?? -1) > after).map(tool => tool.name))];
  return <section className="session-summary" id={id} aria-label="会话总结" tabIndex={0}>
    <dl>
      {firstPrompt && <><dt>{history.hasMore ? '最早可见请求' : '起始请求'}</dt><dd>{excerpt(sentAttachments(firstPrompt.text).text, 140)}</dd></>}
      {latestPrompt && latestPrompt !== firstPrompt && <><dt>最新请求</dt><dd>{excerpt(sentAttachments(latestPrompt.text).text, 140)}</dd></>}
      {latestReply && <><dt>最近回复</dt><dd>{excerpt(latestReply.text, 180)}</dd></>}
      {recentTools.length > 0 && <><dt>最近回复中的工具</dt><dd>{recentTools.join('、')}</dd></>}
      {location && <><dt>项目范围</dt><dd>{location.project || '普通对话'}</dd></>}
      <dt>工作目录</dt><dd>{cwd || '未报告'}</dd>
    </dl>
  </section>;
}

/** A file the message referenced by upload path, with a lazily read text preview. */
function AttachmentRecord({ attachment, sessionId }: { attachment: SentAttachment; sessionId: string }) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<{ value: FilePreview } | { error: string }>();
  useEffect(() => {
    if (!open || preview) return;
    const controller = new AbortController();
    previewSessionFile(sessionId, attachment.path, controller.signal).then(value => setPreview({ value }), failure => {
      if (!controller.signal.aborted) setPreview({ error: errorText(failure) });
    });
    return () => controller.abort();
  }, [open, preview, sessionId, attachment.path]);
  return <details className="session-attachment-record" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <SessionIcon name="file" />
      <span className="session-attachment-record-title" title={attachment.path}>附件 · {attachment.name}</span>
      <span className="session-attachment-kind">{fileKind(attachment.name)}</span>
      <SessionIcon name="down" />
    </summary>
    <div className="session-attachment-record-body">
      <p><code>{attachment.path}</code></p>
      {!preview ? <p role="status">正在读取预览…</p>
        : 'error' in preview ? <p role="alert">{preview.error}</p>
          : <>
            <pre tabIndex={0} aria-label={`附件预览 ${attachment.name}`}>{preview.value.text}</pre>
            {preview.value.truncated && <p>仅预览开头 64 KB。</p>}
          </>}
    </div>
  </details>;
}

/** The streaming reply's row: it renders for each chunk on its own, and keeps the thread's tail in view (`onGrow`). */
function StreamingMessage({ reply, sessionId, onError, onGrow }: {
  reply: StreamedReply; sessionId: string; onError: (message: string) => void; onGrow: () => void;
}) {
  const [text, setText] = useState(reply.text);
  useLayoutEffect(() => {
    setText(reply.text);
    return reply.subscribe(setText);
  }, [reply]);
  useLayoutEffect(() => { onGrow(); }, [text, onGrow]);
  const value = useMemo<Message>(() => ({ role: 'assistant', text }), [text]);
  return <MessageRow value={value} sessionId={sessionId} streaming onError={onError} />;
}

/** A user message's 「从此处编辑」 and 「新会话」, the same functions for every row and render. */
type MessageActions = { edit: (message: Message) => void; cancelEdit: () => void; fork: (entryId: string) => void };

/** Memoized: a finished row renders again only when its own props change, not for each streamed chunk or call update. */
const MessageRow = memo(function MessageRow({ value, switchedName, switchedTitle, targetId, selected, onError, streaming = false,
  messageKey, sessionId, final = false, actions, edit, fork }: {
  value: Message; targetId?: string; selected?: boolean; onError: (message: string) => void; streaming?: boolean;
  /** A reply continues its turn under the turn's head; one written by another model than the reply before it names it. */
  switchedName?: string;
  switchedTitle?: string;
  /** Identifies the row when a tab restores its reading position. */
  messageKey?: string;
  /** The session whose working directory holds the message's attachments (their previews). */
  sessionId: string;
  /**
   * A reply that answers its ended turn keeps its actions row under it, with its time (pi-web: the time on the last reply
   * of a turn); the replies before it, and those of a turn still running, float 复制 at their top right instead.
   */
  final?: boolean;
  actions?: MessageActions;
  /** 「从此处编辑」 for a user message in the history: `editing` while the composer holds its edit, `locked` when it cannot start. */
  edit?: 'ready' | 'locked' | 'editing';
  /** 「新会话」 for a user message in the history: `busy` while it creates the session, `locked` when it cannot start. */
  fork?: 'ready' | 'locked' | 'busy';
}) {
  const assistant = value.role === 'assistant';
  const [copied, setCopied] = useState(false);
  const sent = assistant ? undefined : sentAttachments(value.text);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), copiedMs);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copy() {
    try {
      await copyText(value.text);
      setCopied(true);
    } catch { onError('复制失败，请手动复制。'); }
  }
  // pi-web's message actions: 复制 · 从此处编辑 · 新会话 · time under a prompt; 复制 · time under a turn's answer.
  const time = value.timestamp !== undefined && (!assistant || final) && !streaming
    ? <time dateTime={new Date(value.timestamp).toISOString()}>{messageTime.format(value.timestamp)}</time> : null;
  const canCopy = !streaming && Boolean(value.text.trim());
  return <article className="session-message" data-role={value.role} data-streaming={streaming || undefined} id={targetId}
    data-message-key={messageKey} data-selected={selected || undefined} data-editing={edit === 'editing' || undefined}
    data-intermediate={assistant && !final || undefined} tabIndex={targetId ? -1 : undefined}>
    {(assistant || sent?.text) && <div className="session-message-body">
      {!assistant && <h2 className="session-sr-only">你</h2>}
      {switchedName !== undefined && <p className="session-model-switch" title={switchedTitle}>改用 <span className="session-model-name">{switchedName}</span></p>}
      {assistant ? <SafeSessionMarkdown text={value.text} streaming={streaming} /> : <p className="session-message-text">{sent?.text}</p>}
    </div>}
    {sent && sent.attachments.length > 0 && <ul className="session-attachment-records" aria-label="消息附件">
      {sent.attachments.map(item => <li key={item.path}><AttachmentRecord attachment={item} sessionId={sessionId} /></li>)}
    </ul>}
    {(canCopy || time || edit || fork) && <div className="session-message-actions" role="group" aria-label="消息操作">
      {canCopy && <button className="session-plain" type="button" title="复制消息" data-copied={copied || undefined} onClick={() => void copy()}>
        <SessionIcon name={copied ? 'check' : 'copy'} />{copied ? '已复制' : '复制'}</button>}
      {edit && actions && (edit === 'editing'
        ? <button className="session-plain" type="button" title="取消编辑" data-active onClick={actions.cancelEdit}><SessionIcon name="close" />取消</button>
        : <button className="session-plain" type="button" title="从此处编辑，此会话内创建分支" disabled={edit === 'locked'}
          onClick={() => actions.edit(value)}><SessionIcon name="back" />从此处编辑</button>)}
      {fork && actions && value.entryId !== undefined && <button className="session-plain" type="button"
        title={fork === 'busy' ? '正在创建新会话…' : '新会话，从此处创建独立副本'} disabled={fork !== 'ready'} data-active={fork === 'busy' || undefined}
        onClick={() => actions.fork(value.entryId!)}>
        <SessionIcon name="flow" />{fork === 'busy' ? '创建中…' : '新会话'}</button>}
      {time}
    </div>}
  </article>;
});
