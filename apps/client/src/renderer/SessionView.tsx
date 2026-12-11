import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import type { BackgroundTask, ContextUsage, ModelRef } from '@polyforge/shared';
import { hostBackground, onHostBackground } from '../shared/background-store.ts';
import { connectionSnapshot, subscribeConnection } from '../shared/connection-status.ts';
import { AnswerLost, CommandOutcomeUnknown, errorText, harnessLabel, HostUnavailable, runtimeCapability, TurnRefused } from '../shared/contract.ts';
import type {
  Answer, Connection, DeliveryMode, EventPacket, History, ImageAttachment, Lease, Message, ReplyStamp, Session, Transport,
} from '../shared/contract.ts';
import { connectionLink } from '../shared/connection-status.ts';
import type { ConnectionLink } from '../shared/connection-status.ts';
import { randomUuid } from '../shared/wire.ts';
import { usePullRefresh, usePullUpRefresh } from './pull-refresh.ts';
import { connectionLost } from './host-login.ts';
import { checkAttachmentLimits, pastedFiles, prepareAttachments, SessionAttachments } from './SessionAttachments.tsx';
import type { ComposerAttachment } from './SessionAttachments.tsx';
import { FileLinkProvider, useFileLinks } from './FileLinks.tsx';
import { ContextMeter } from './SessionContextMeter.tsx';
import { DialogCard } from './SessionDialog.tsx';
import type { OpenDialog } from './SessionDialog.tsx';
import { MessageLocks, MessageRow, ShowThinking, StreamRate, StreamedReply, StreamingMessage } from './SessionMessage.tsx';
import type { Blocks, MessageActions } from './SessionMessage.tsx';
import { TurnActivity, WorkingLine } from './TurnActivity.tsx';
import { reuseHistory } from './history-reuse.ts';
import { cachedHistory, keepHistory } from './history-cache.ts';
import { HistoryFailure, HistorySkeleton } from './HistorySkeleton.tsx';
import { SessionPermissionPicker, useSessionPermissions } from './SessionPermissions.tsx';
import { AgentDetailContext, SessionTools } from './SessionTools.tsx';
import { emptyToolRuns, reduceToolRuns } from './tool-runs.ts';
import { HistoryImageSession } from './HistoryImages.tsx';
import type { MessageLook } from './SessionTools.tsx';
import type { ToolRun } from './tool-runs.ts';
import { SessionBackground, SessionState } from './SessionRunningList.tsx';
import { SessionRunningDetail } from './SessionRunningDetail.tsx';
import { WorktreeActionsContext } from './SubagentWorktree.tsx';
import type { WorktreeActions } from './SubagentWorktree.tsx';
import { runningWork } from './session-running.ts';
import { modelDisplay } from './model-label.ts';
import { SessionIcon } from './SessionIcon.tsx';
import { SessionModelControls } from './SessionModelControls.tsx';
import type { HarnessChoice } from './SessionModelControls.tsx';
import { useSessionOptions } from './useSessionOptions.ts';
import { sentAttachments, uploadSessionFile } from './session-upload.ts';
import { sessionPlace } from './session-place.ts';
import { useComposerMenus } from './ComposerMenus.tsx';
import { builtinDraft, paletteCommands } from './slash-commands.ts';
import type { BuiltinCommand } from './slash-commands.ts';
import { continueMarkdownLists } from './markdown-list-continuation.ts';
import { usePhone } from './mobile-shell.ts';
import { quietTimes } from './session-time.ts';
import { sendQueue } from './send-queue.ts';
import { SendQueueList } from './SendQueueList.tsx';
import type { QueuedMessage } from './send-queue.ts';
import { deliveryFor, draftOf, fromQueued, kindLabel, nextToSend, pendingStatus, queueLine, restoreDraft, takeBack } from './pending-send.ts';
import type { PendingDraft, PendingSend } from './pending-send.ts';
import { call } from './transport.ts';
import { toast } from './ui/index.ts';
import { FeedbackContext } from './feedback/context.ts';
import './pull-refresh.css';
import './session-view.css';

const idle: Lease = { running: false, awaiting: false };
/** A session the view watches: one at work, or with background work (the running list above the composer shows it). */
const watched = (lease: Lease) => lease.running || lease.awaiting || Boolean(lease.background);
const empty: History = { messages: [], tools: [], entryIds: [], hasMore: false };
const retryDelays = [300, 900, 1_800];
// Container startup can outlast the short budget for an isolated SSE failure.
const outageDelays = [1_000, 2_000, 4_000, 8_000, ...Array<number>(9).fill(10_000)];
const stableStreamMs = 15_000;
// The first read of a session shown from nothing holds fewer rows, so it shows sooner; the earlier ones follow as the
// thread scrolls up, and later reads hold the host's default.
const firstPage = 20;
/** Away this long (a phone asleep, the app in the background), a watch that looks connected is watched again on return. */
const wakeAfterMs = 20_000;
const messageKey = (message: Message, index: number) => message.entryId !== undefined ? `entry-${message.entryId}` : `index-${index}`;
const emptyQueue = { steeringCount: 0, followUpCount: 0, steering: [] as string[], followUp: [] as string[] };

export const forkUnknownText = '新会话结果未知，请刷新会话列表核对。';
/** 「新会话」 from a user message: the history row it starts before, while the workstation creates it or its outcome is unknown. */
export type ForkAttempt = { phase: 'submitting' | 'unknown'; entryId: string };

/**
 * The live messages a history read leaves to show, as pi-web keepStreamedMessages: the read is the truth for what came
 * before it started (`arrived` at or before `seen`) — one it leaves out lies before its tail, as on a refreshed page, and
 * kept it would show after the whole history. Of those that came since, it drops the ones it holds: the host names the
 * row it recorded each under (host.ts stamp), where pi-web compares the messages.
 */
function remainingMessages(history: Pick<History, 'entryIds'>, live: Message[], arrived: WeakMap<Message, number>, seen: number) {
  const held = new Set(history.entryIds);
  const left = live.filter(message => (arrived.get(message) ?? Number.MAX_SAFE_INTEGER) > seen
    && (message.entryId === undefined || !held.has(message.entryId)));
  return left.length === live.length ? live : left;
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
  /** The message sent and not yet shown by the host (pending-send.ts): it stands at the end of the conversation. */
  pending?: PendingSend;
  /** The user stopped the last turn; the runtime stays released until 恢复 or the next turn. */
  paused?: boolean;
  /** 「从此处编辑」: the history row id of the user message the next send replaces, with everything after it. */
  editing?: string;
};
export const emptyComposer: ComposerState = { draft: '', attachments: [], references: [] };

/**
 * The request IDs whose echo this page saw: a lost answer for one of them does not queue it again. Page-wide, as the send
 * queue is: a send outlives its view (a tab switch).
 */
const echoed = new Set<string>();
/** What the composer held for a queued message (request ID → draft), for 编辑: its attachments and memory reference. */
const drafts = new Map<string, PendingDraft>();
/** The session's state changed between the read a send was based on and the send. */
class StateChanged extends Error {}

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

/** A tool call that ended in this page's stream (SessionPanel's `onToolEnd`). */
export type ToolEnd = { toolCallId: string; toolName: string; isError: boolean; output?: string };

/**
 * The session component: its history stream, rows, tool rows, composer and controls (lanes/D26-dist/SESS/interface.md).
 * The conversation page shows it as SessionView; another page embeds it by session id.
 */
export type SessionPanelProps = {
  transport: Transport;
  connection: Connection;
  /** The session shown: looked up in `connection.list` unless `session` is given. */
  sessionId: string;
  /** The session's row, for one the host's list does not carry (yet). */
  session?: Session;
  /** The composer state the host keeps (the conversation page keeps one per session); without it the panel keeps its own. */
  composer?: ComposerState;
  updateComposer?: (update: (current: ComposerState) => ComposerState) => void;
  /** The root: the page's <main> (the conversation page), or a named region inside the host's page (default). */
  landmark?: 'main' | 'region';
  /** The root's accessible name. */
  label?: string;
  /** The 「工作空间 · 主机」 place above the composer; the state and 总结 stay without it. */
  showLocation?: boolean;
  /** A turn ended (finished, stopped or failed). */
  onSettled?: () => void;
  /** The session started or stopped running, or started or stopped waiting for an answer (App reads the list at once). */
  onActivity?: () => void;
  /** A tool call reported its end on this page's stream (not for the history's calls). */
  onToolEnd?: (tool: ToolEnd) => void;
  /** 「新会话」 from the user message of history row `entryId`; App opens the new session in a new tab. */
  onFork?: (entryId: string) => Promise<void>;
  fork?: ForkAttempt;
  onForgetFork?: () => void;
  /** 'modifier' sends with Ctrl/⌘+Enter and leaves Enter for new lines. */
  sendKey?: 'enter' | 'modifier';
  /** 显示思考过程: a reply's thinking summary above its text. */
  showThinking?: boolean;
  location?: SessionLocation;
  /** Offered in the composer until the session has its first message. */
  harnessChoice?: HarnessChoice;
  onManageConnections?: () => void;
  /** The composer's /new: opens a new session as the sidebar's 「+」 does. Without it the palette offers none. */
  onNewSession?: () => void;
  /**
   * A deleted workspace's session (pass it archived): read-only history. `onContinue` starts a new session with a draft
   * that carries this one's gist (「另起新会话继续」).
   */
  readOnly?: { workspace: string; removedWorkspaceLabel: string; onContinue?: (draft: string) => void };
};

type PanelProps = Omit<SessionPanelProps, 'sessionId' | 'session' | 'composer' | 'updateComposer'> & {
  session: Session; composer: ComposerState; updateComposer: (update: (current: ComposerState) => ComposerState) => void;
};

/** The conversation page's session: the panel as the page's main landmark, its composer kept by App per session. */
export function SessionView(props: Omit<SessionPanelProps, 'sessionId' | 'landmark' | 'composer' | 'updateComposer'> & {
  session: Session; composer: ComposerState; updateComposer: PanelProps['updateComposer']; onSettled: () => void;
}) {
  return <SessionPanel {...props} sessionId={props.session.id} landmark="main" />;
}

export function SessionPanel({ sessionId, session: given, composer, updateComposer, ...props }: SessionPanelProps) {
  const session = given ?? props.connection.list.sessions.find(row => row.id === sessionId);
  if (!session) {
    const Root = props.landmark === 'main' ? 'main' : 'section';
    return <Root className="session-view" aria-label={props.label ?? '当前会话'}>
      <p className="session-empty-note" role="status">会话不在主机会话列表中。</p>
    </Root>;
  }
  // Another session (or host) is another panel: no state of the one before carries over.
  const key = `${props.connection.key}:${session.id}`;
  return composer && updateComposer
    ? <SessionBody key={key} {...props} session={session} composer={composer} updateComposer={updateComposer} />
    : <OwnComposer key={key} {...props} session={session} />;
}

/** A host that keeps no composer state: the panel keeps it, for this session only. */
function OwnComposer(props: Omit<PanelProps, 'composer' | 'updateComposer'>) {
  const [composer, setComposer] = useState(emptyComposer);
  return <SessionBody {...props} composer={composer} updateComposer={setComposer} />;
}

function SessionBody({ transport, session, connection, onSettled, onActivity, onToolEnd, composer, updateComposer, onFork, fork, onForgetFork,
  sendKey = 'enter', showThinking = true, location, harnessChoice, onManageConnections, onNewSession, readOnly, landmark = 'region',
  label = '当前会话', showLocation = true }: PanelProps) {
  const { id } = session;
  const { key } = connection;
  const unavailable = runtimeCapability(session.harness, connection.claude);
  // What this page showed of the session last time it was open: shown at once while the first read brings it up to date.
  const [cached] = useState(() => cachedHistory(`${key}:${id}`));
  const [history, setHistory] = useState<History>(cached ?? empty);
  // The first read failed with nothing shown: why ('' when the connection is down), until a read succeeds.
  const [readFailure, setReadFailure] = useState<string>();
  const [live, setLive] = useState<Message[]>([]);
  // The order live messages and calls reached this page: the turn in progress shows them interleaved as they happened.
  const arrival = useRef(0);
  const arrivals = useRef(new WeakMap<Message, number>());
  const [reply] = useState(() => new StreamedReply());
  const [activity] = useState(() => new TurnActivity());
  const [streaming, setStreaming] = useState(false);
  // A prompt this page sent that the host took, the model silent since: when it was taken. The at-work line counts from
  // it (TurnActivity.tsx). `heardModel`: the model has answered the latest prompt with a frame of its own (or the turn
  // ended), so a late answer from the host starts no wait.
  const [waitingSince, setWaitingSince] = useState<number>();
  const heardModel = useRef(true);
  // Thinking alone shows the streamed row only while 显示思考过程 is on.
  useLayoutEffect(() => {
    reply.showThinking = showThinking;
    setStreaming(reply.shows);
  }, [reply, showThinking]);
  // The model writes the reply, whatever of it shows (hidden thinking, a call's arguments): its head has its rate.
  const [replying, setReplying] = useState(false);
  useLayoutEffect(() => {
    const read = () => setReplying(reply.writes || activity.calls.length > 0);
    read();
    const unsubscribe = reply.subscribe(read);
    const unwatch = activity.subscribe(read);
    return () => {
      unsubscribe();
      unwatch();
    };
  }, [reply, activity]);
  const [tools, dispatchTools] = useReducer(reduceToolRuns, emptyToolRuns);
  const [status, setStatus] = useState<Lease>({ running: connection.list.running.includes(id), awaiting: connection.list.awaiting.includes(id) });
  const [leaseKnown, setLeaseKnown] = useState(false);
  const [loading, setLoading] = useState(true);
  const [paging, setPaging] = useState(false);
  const [ready, setReady] = useState(false);
  const { draft, attachments, references, attaching, editing, pending } = composer;
  // A message on its way: the conversation's history and the session's controls hold still until the host answers.
  const sending = pending?.phase === 'sending';
  // What the stream's handlers read of the composer (its effect does not restart for it): the message waiting for its
  // echo, and how many user messages the conversation shows that the history does not hold yet.
  const pendingNow = useRef(pending);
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
  // Background work still running (Claude's background Bash and Monitor, the Pi extensions' tasks), for the running list:
  // as the host reports every session's while its frames are live (background-store.ts), else as this view's watch does.
  const [watchedTasks, setTasks] = useState<BackgroundTask[]>([]);
  const hostWork = useSyncExternalStore(onHostBackground, hostBackground);
  const tasks = useMemo(() => hostWork.live ? [...hostWork.sessions.get(session.id) ?? []] : watchedTasks,
    [hostWork, session.id, watchedTasks]);
  // The background work or sub-agent whose detail panel is open (one at a time); it follows the task's reports, its end
  // included.
  const [detail, setDetail] = useState<BackgroundTask>();
  // A report the host broadcast while this view's watch is away: the open detail follows it too.
  useEffect(() => {
    if (hostWork.live) setDetail(open => open && (tasks.find(task => task.taskId === open.taskId) ?? open));
  }, [hostWork.live, tasks]);
  // The cards of background sub-agents still running: they report on after their turn (SessionTools `background`).
  const backgroundAgents = useMemo(() => new Set(tasks.flatMap(task =>
    task.kind === 'agent' && task.status === 'running' && task.toolKey ? [task.toolKey] : [])), [tasks]);
  // A sub-agent card's 「查看详情」: its background task while it runs as one, else its session by the runtime's id.
  const openAgent = useCallback((run: ToolRun) => {
    const agentId = run.agent?.agentId;
    if (!agentId) return;
    const description = run.args?.description;
    setDetail(tasks.find(task => task.taskId === agentId) ?? {
      taskId: agentId, kind: 'agent', label: typeof description === 'string' && description.trim() ? description.trim() : run.name,
      status: run.agent!.status, toolKey: run.key, detail: 'transcript', ...(run.agent!.startedAt ? { startedAt: run.agent!.startedAt } : {}),
    });
  }, [tasks]);
  // A tool card the running list asked to show: the fold that holds it opens, then the card is opened and brought into view.
  const [reveal, setReveal] = useState<{ key: string }>();
  // An isolated sub-agent's worktree on its card (SubagentWorktree.tsx): stable, so the memoised cards keep theirs.
  const worktreeActions = useMemo<WorktreeActions>(() => ({
    read: taskId => call(transport, 'subagentWorktree', { key, id, taskId }),
    remove: taskId => call(transport, 'removeSubagentWorktree', { key, id, taskId }),
  }), [transport, key, id]);
  const [error, setError] = useState('');
  // A reply's file paths open in the files panel (FileLinks.tsx); a click's notice stays above the composer.
  const fileLinks = useFileLinks(session);
  const [streamError, setStreamError] = useState('');
  // The turn in progress reported a run error: when it ends, its process stays open (as a stopped turn's does).
  const [turnFailed, setTurnFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [queue, setQueue] = useState(emptyQueue);
  const [usage, setUsage] = useState<ContextUsage>();
  const [refreshing, setRefreshing] = useState(false);
  // Read back more than a quarter of a screen from the newest message: 「回到最新消息」 shows, marked when more came since.
  const [distant, setDistant] = useState(false);
  const [unseen, setUnseen] = useState(false);
  const [olderSentinel, setOlderSentinel] = useState<HTMLElement | null>(null);
  const api = useRef<{
    /** `request`: the send's request ID; `retry`, it went before and its outcome is unknown (the host answers it once). */
    send: (text: string, images: ImageAttachment[], delivery?: DeliveryMode, editOf?: string, request?: { id: string; retry?: true }) => Promise<void>;
    /** Sends this session's queued message now if the view's connection allows; it stays queued while it cannot go. */
    flush: () => Promise<void>;
    /** The host took the sent message `requestId`. */
    took: (requestId: string, delivery?: DeliveryMode) => void;
    /** The session runs no turn and waits for no answer, as the last status read said. */
    idle: () => boolean;
    stop: () => Promise<'requested' | 'idle'>;
    resume: () => Promise<void>;
    refresh: () => Promise<boolean>;
    older: () => Promise<void>;
    answer: (request: OpenDialog, answer: Answer) => Promise<void>;
  } | null>(null);
  // The host's callbacks, read when the stream reports (the stream's effect does not restart for a new callback).
  const notify = useRef({ onSettled, onActivity, onToolEnd });
  const thread = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const phone = usePhone();
  // The message box comes and goes with the composer; its line breaks continue Markdown lists while it is there.
  const inputRef = useCallback((element: HTMLTextAreaElement | null) => {
    input.current = element;
    const detach = continueMarkdownLists(element);
    return () => {
      input.current = null;
      detach?.();
    };
  }, []);
  const summaryId = useId();
  const summaryToggle = useRef<HTMLButtonElement>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const feedback = useContext(FeedbackContext);
  const [turnTarget, setTurnTarget] = useState<string>();
  const turnPrefix = useId();
  const rail = useRef<HTMLElement>(null);
  const positionKey = `${key}:${id}`;
  const restoring = useRef(readingPositions.get(positionKey));
  const follow = useRef(restoring.current?.follow ?? true);
  const savePosition = useRef(0);
  const beforePrepend = useRef<{ height: number; top: number } | null>(null);
  // The streaming row grew since the size observer last ran (followReply).
  const streamGrew = useRef(false);
  useLayoutEffect(() => { notify.current = { onSettled, onActivity, onToolEnd }; }, [onSettled, onActivity, onToolEnd]);
  useLayoutEffect(() => { composerUpdate.current = updateComposer; }, [updateComposer]);
  useLayoutEffect(() => {
    pendingNow.current = pending;
  });
  useLayoutEffect(() => {
    const el = thread.current;
    if (!el) return;
    const anchor = beforePrepend.current;
    const saved = restoring.current;
    if (anchor) {
      el.scrollTop = anchor.top + el.scrollHeight - anchor.height;
      beforePrepend.current = null;
    } else if (saved && (!loading || cached)) {
      // Return to the message that was at the top when this tab was last shown.
      restoring.current = undefined;
      const target = saved.anchor && [...el.querySelectorAll<HTMLElement>('[data-message-key]')]
        .find(item => item.dataset.messageKey === saved.anchor!.key);
      if (saved.follow) el.scrollTop = el.scrollHeight;
      else el.scrollTop = target ? el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.anchor!.offset : saved.top;
    } else if (follow.current) el.scrollTop = el.scrollHeight;
    streamGrew.current = false;
    // `status`: the line that a running turn is at work comes and goes with it.
  }, [history, live, streaming, tools, loading, status]);
  // The streaming row grows on its own chunks (the view does not render for them): a reader scrolled up hears of it.
  // Following them is the transcript's size observer's, after the frame's layout: a read of scrollHeight here, in a
  // layout effect, would lay the whole transcript out once more for every chunk.
  const followReply = useCallback(() => {
    if (!thread.current) return;
    if (follow.current) streamGrew.current = true;
    else setUnseen(true);
  }, []);
  useEffect(() => () => cancelAnimationFrame(savePosition.current), []);
  useLayoutEffect(() => {
    const el = thread.current;
    if (!el) return;
    // After a layout a following thread takes its new tail into view: always when its own box changed, but for its
    // content only when the streaming row grew. Content that changes on its own (a diagram drawn late, a card the
    // reader opens or swaps to its code) is not followed: the control just clicked stays under the pointer.
    const observer = new ResizeObserver(entries => {
      const grew = streamGrew.current;
      streamGrew.current = false;
      if (!follow.current || beforePrepend.current || restoring.current) return;
      if (grew || entries.some(entry => entry.target === el)) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    const content = el.querySelector(':scope > .session-transcript');
    if (content) observer.observe(content);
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
    let historyView = cached ?? empty;
    // A remembered history may hold earlier pages, which a read of the latest rows keeps.
    let paged = Boolean(cached);
    let historyShown = Boolean(cached);
    let pagePending = false;
    let lastSync = 0;
    let streamFailed = false;
    let suspended = false;
    let connectedAt = 0;
    let retryIndex = 0;
    let outageFailures = 0;
    let retryInFlight = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    // `resolve(resumed)`: the watch connected, having caught up with what the view missed (README「Event stream」) or not.
    let watcher: { token: string; promise: Promise<boolean>; resolve: (resumed: boolean) => void; reject: (error: Error) => void } | undefined;
    // The watch that has connected on a host that keeps the session's journal, and the token a lost one watches again
    // with to catch up from where it stood.
    let connectedToken: string | undefined;
    let resumeToken: string | undefined;
    let flushing = false;
    // The sent message whose turn ended (or a status read found idle) before its echo was seen: the next history read
    // says whether the runtime took it in; `lastNotice`, the run error the turn reported, says why not.
    let settledFor: string | undefined;
    let settledAborted = false;
    // The last turn this view saw end was stopped: what it had not taken in never will be.
    let lastStopped = false;
    // This view saw the turn end (its `settled` event), with no run error: a message it ran without an echo went.
    let settledSeen = false;
    let lastNotice = '';
    // A status read or a watch reported whether the session runs: until then a message queued for a turn's end waits.
    let leased = false;
    // A history read met the outage: it goes again once the connection is back (the connection bar says why meanwhile).
    let historyStale = false;
    // The first history read is on its way. The status read beside it shows the composer's model and permission at once,
    // but leaves the watch and the queue to the read's end: a queued message goes only once a history says whether it went.
    let opening = true;
    // What streamed before an outage is out of date, but stays on screen until something replaces it in the same render:
    // the reply's live snapshot, or a history read once the turn has ended (it then holds the whole reply). Clearing
    // first left the thread without the reply until the read came back.
    let staleStream = false;
    // A new watch's `connected` comes with the host's replay in the same answer, the reply being written last
    // (host.ts subscribe): a history read sent after it that finds no `snapshot` came means no reply is being written,
    // so the stale one goes with that read. The read's number when it connected, or undefined once a snapshot came.
    let replayRead: number | undefined;
    const outbox = sendQueue();
    const address = { key, id };
    const showError = (failure: unknown) => { if (!closed && !connectionLost(failure)) setError(errorText(failure)); };
    const setBlocks = (next: Blocks | ((blocks: Blocks) => Blocks), stamp?: ReplyStamp, thoughts?: Blocks) =>
      setStreaming(reply.update(next, stamp, thoughts));

    /** The host showed the message: it leaves the end of the conversation, and the send queue if it waited there. */
    function shown(requestId: string) {
      echoed.add(requestId);
      outbox.remove(id, requestId);
      composerUpdate.current(current => current.pending?.requestId === requestId ? { ...current, pending: undefined } : current);
    }

    /**
     * A user message reached the view: live (`echo`) or in a history read (`value`). The host names the send a user
     * message echoes by its request ID (host.ts stamp), so the one naming the sent message's is its copy — also after a
     * resend with that ID, or after a reload. A read after its turn ended without that echo fails it.
     */
    function heard(value?: History, echo?: Message) {
      const users = echo ? [echo] : value?.messages.filter(message => message.role === 'user') ?? [];
      const named = new Set(users.flatMap(message => message.requestId ?? []));
      for (const entry of outbox.list(id)) {
        if (!named.has(entry.requestId)) continue;
        echoed.add(entry.requestId);
        outbox.remove(id, entry.requestId);
      }
      if (value) orphaned(named);
      const sent = pendingNow.current;
      if (!sent) return;
      const requestId = sent.requestId;
      const ours = (message: Message) => message.role === 'user' && message.requestId === requestId;
      if (echo ? ours(echo) : value?.messages.some(ours)) {
        settledFor = undefined;
        shown(requestId);
        return;
      }
      if (!value || settledFor !== requestId || sent.phase !== 'sent') return;
      settledFor = undefined;
      // A turn that ended cleanly ran it without an echo of its own (Pi's /compact, adapters/pi.ts); one that reported a
      // run error (a runtime that did not start) or was stopped first never took it in. A turn that ended while no view
      // watched it (a tab switch) told this one neither: whether it went is checked against the history.
      const reason = lastNotice || (settledAborted ? '回合已停止，这条消息没有送达。' : '');
      if (!reason && settledSeen) return shown(requestId);
      if (!reason) {
        composerUpdate.current(current => current.pending?.requestId === requestId && current.pending.phase === 'sent'
          ? { ...current, pending: { ...current.pending, phase: 'unknown' } } : current);
        return;
      }
      // The run error says it under the message: the notice above the composer goes.
      setError(current => current === lastNotice ? '' : current);
      composerUpdate.current(current => current.pending?.requestId === requestId && current.pending.phase === 'sent'
        ? { ...current, pending: { ...current.pending, phase: 'failed', error: reason } } : current);
    }

    /** The turn ended, or the session reads idle, while the sent message waits for its echo: the history says if it went. */
    function settledBeforeEcho() {
      const sent = pendingNow.current;
      if (!sent || (sent.phase !== 'sent' && sent.phase !== 'sending')) return false;
      settledFor = sent.requestId;
      return true;
    }

    /**
     * A steer or follow-up the host took whose echo a read of the idle session does not hold: a stopped turn never took
     * it in; a turn that ended unseen (a tab switch) may have — whether it went is checked against the history.
     */
    function orphaned(named: ReadonlySet<string>) {
      if (current.running || current.awaiting || !leased) return;
      for (const entry of outbox.list(id)) {
        if (entry.state !== 'delivered' || named.has(entry.requestId)) continue;
        outbox.update(id, entry.requestId, lastStopped ? { state: 'failed', error: '回合已停止，这条消息没有送达。' } : { state: 'unknown' });
      }
    }

    async function readHistory(recovering = false) {
      const revision = ++historyRead;
      const seen = arrival.current;
      try {
        const value = await call(transport, 'history', historyShown ? address : { ...address, tail: firstPage });
        if (closed || historyRead !== revision) return false;
        opening = false;
        historyStale = false;
        historyShown = true;
        setReadFailure(undefined);
        const loaded = paged ? keepLoadedHistory(historyView, value) : value;
        if (loaded === value) paged = false;
        // The rows it shows already keep their objects, so they do not render again (history-reuse.ts).
        historyView = reuseHistory(historyView, loaded);
        setHistory(historyView);
        if (staleStream && (!current.running || (replayRead !== undefined && revision > replayRead))) {
          staleStream = false;
          replayRead = undefined;
          setBlocks({});
        }
        // The live calls of earlier turns the read no longer holds go, as a refreshed page would not show them.
        dispatchTools({ type: 'history', keys: new Set(historyView.tools.map(tool => tool.key)), before: seen });
        // After a gap the durable snapshot can contain messages that never appeared in SSE.
        setLive(messages => recovering ? [] : remainingMessages(historyView, messages, arrivals.current, seen));
        heard(value);
        void flush();
        return true;
      } catch (failure) {
        if (historyRead !== revision) return false;
        opening = false;
        if (!recovering && connectionLost(failure)) historyStale = true;
        // With nothing shown the failure takes the thread's place, with its retry; the connection's is the bar's to say.
        if (!historyShown) {
          if (!closed) setReadFailure(connectionLost(failure) ? '' : errorText(failure));
          if (recovering) outageOrError(failure, recovering);
        } else outageOrError(failure, recovering);
        return false;
      } finally { if (!closed && historyRead === revision) setLoading(false); }
    }

    /**
     * A read made to recover a lost connection fails with the outage: its cause goes to the session link (streamError,
     * the connection bar's), not to the session's own notices (CONN-BAR interface §5). Any other read shows its error,
     * unless it got no answer at all: that is the connection bar's too (showError).
     */
    function outageOrError(failure: unknown, recovering: boolean) {
      if (!recovering) showError(failure);
      else if (streamFailed && !closed) setStreamError(errorText(failure));
    }

    function report(value: Lease) {
      leased = true;
      const changed = value.running !== current.running || value.awaiting !== current.awaiting;
      current = value;
      if (changed) notify.current.onActivity?.();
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
      // A watch that had connected may catch up from where it stood: the view keeps what it shows until the host says it
      // no longer keeps what was missed.
      if (watcher && watcher.token === connectedToken) resumeToken = watcher.token;
      connectedToken = undefined;
      replayRead = undefined;
      if (watcher) {
        watcher.reject(new Error(text));
        void call(transport, 'unwatch', { key, watch: watcher.token }).catch(() => undefined);
        watcher = undefined;
      }
      if (connectedAt && Date.now() - connectedAt >= stableStreamMs) retryIndex = 0;
      connectedAt = 0;
      streamFailed = true;
      // No input request can be answered until the watch is back; one it catches up with comes again.
      setDialogs([]);
      if (!resumeToken) {
        dispatchTools({ type: 'stream-gap' });
        setTasks([]);
      }
      setReady(false);
      setStreamError(text);
      scheduleRecovery();
    }

    /** The status read is due: 2.5 s after the last one while the session runs, 30 s otherwise. */
    function syncDue() {
      return Date.now() - lastSync >= (current.running ? 2_500 : 30_000);
    }

    /**
     * The watch may have died without an error (a phone that slept or changed networks): let it go and watch again,
     * catching up from where it stood on a host that keeps the session's journal, else joining the reply as it stands.
     * False when the new watch failed (failed() says why and retries).
     */
    async function rewatch() {
      const old = watcher;
      if (!old || closed) return true;
      const token = old.token === connectedToken ? old.token : undefined;
      watcher = undefined;
      connectedToken = undefined;
      old.promise.catch(() => undefined);
      old.reject(new Error('正在重新连接实时事件。'));
      // The same token watches again only after its channel closed, or the late close would end the new one.
      const closing = call(transport, 'unwatch', { key, watch: old.token }).catch(() => undefined);
      if (token) {
        resumeToken = token;
        await closing;
        if (closed || watcher) return true;
      }
      try {
        await watch(token, Boolean(token));
        return true;
      } catch { return false; }
    }

    let awayAt = 0;
    function away() { if (!awayAt) awayAt = Date.now(); }
    /** Whether the page comes back from long enough away that its watch may be dead; the absence ends here. */
    function backFromAway() {
      const long = awayAt > 0 && Date.now() - awayAt >= wakeAfterMs;
      awayAt = 0;
      return long;
    }

    /**
     * Back from where a visibility change may not say so (pageshow, window focus, the network back online): a lost
     * watch reconnects now; a watch that looks connected is watched again after a long absence or a new network, and a
     * due status read runs.
     */
    function wake(fresh: boolean) {
      const long = backFromAway();
      if (closed || document.visibilityState !== 'visible') return;
      if (streamFailed) return onVisibility();
      if (fresh || long) void rewatch();
      if (syncDue()) void sync();
    }

    /** Back in view: reconnect now, not after the rest of the backoff; read the status now if a read is due (poll.ts). */
    function onVisibility() {
      if (document.visibilityState !== 'visible') away();
      else if (!closed && !streamFailed && backFromAway()) void rewatch();
      if (!closed && document.visibilityState === 'visible' && !streamFailed && syncDue()) void sync();
      if (closed || document.visibilityState !== 'visible' || !streamFailed) return scheduleRecovery();
      clearTimeout(retryTimer);
      retryTimer = undefined;
      retryIndex = outageFailures = 0;
      void recover();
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
        // First the watch catches up from where it stood; only a host that no longer keeps what was missed (a gap too
        // long, a restarted service) makes the view read the history again.
        let fresh = false;
        if (resumeToken) {
          try { fresh = !await watch(resumeToken, true); } catch {
            outageFailures++;
            return false;
          }
          if (closed) return false;
          if (!fresh) {
            outageFailures = 0;
            setError('');
            void sync(false);
            return true;
          }
        }
        // A new watch has already replaced what was streaming (its `connected`), and may have streamed since.
        if (!fresh) staleStream = true;
        // The lease first: the history read then knows whether the turn ended and the stale reply can go with it.
        const lease = await sync(false, true);
        const loaded = Boolean(lease) && await readHistory(true);
        if (closed) return false;
        if (!lease || !loaded) {
          outageFailures++;
          return false;
        }
        outageFailures = 0;
        setError('');
        if (!lease.running) {
          streamFailed = false;
          retryIndex = 0;
          setStreamError('');
          if (watched(lease)) void watch().catch(() => undefined);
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
        void flush();
      }
    }

    /** `again` with `resume`: a lost watch's token, catching up from where it stood. Resolves with whether it did. */
    function watch(again?: string, resume = false) {
      if (watcher) return watcher.promise;
      suspended = false;
      const token = again ?? randomUuid();
      const { promise, resolve, reject } = Promise.withResolvers<boolean>();
      watcher = { token, promise, resolve, reject };
      void call(transport, 'watch', { ...address, watch: token, ...(resume && { resume: true as const }) }).catch(failure => {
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
        // The host took the message and runs no turn: the turn ended unseen, or a resend got the first one's answer.
        if (!value.running && !value.awaiting && pendingNow.current?.phase === 'sent' && settledFor === undefined && settledBeforeEcho()) {
          settledAborted = false;
          settledSeen = false;
          void readHistory();
        }
        if (finished && !recovering) {
          modelHeard();
          staleStream = true;
          void readHistory();
        }
        if (watched(value) && attach && !opening && !watcher && !streamFailed && !suspended) void watch().catch(() => undefined);
        if (!recovering) void flush();
        return value;
      } catch (failure) {
        if (closed || serial !== revision) return;
        if (attach && !streamFailed) failed(errorText(failure));
        else outageOrError(failure, recovering);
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
        case 'connected': {
          connectedAt = Date.now();
          connectedToken = event.resumable ? token : undefined;
          // It asked to catch up and the host no longer keeps what it missed: what the view showed running may have ended.
          const gap = resumeToken !== undefined && !event.resumed;
          resumeToken = undefined;
          streamFailed = false;
          setStreamError('');
          if (!event.resumed) activity.clear();
          replayRead = event.resumed ? undefined : historyRead;
          if (event.resumed) {
            setReady(true);
            watcher.resolve(true);
            void flush();
            break;
          }
          if (gap) {
            dispatchTools({ type: 'stream-gap' });
            staleStream = true;
            // The turn ended while the view was away: the read that holds the whole reply replaces the stale one.
            if (!event.running) {
              ++serial;
              report({ ...current, running: false });
              void readHistory();
            }
          }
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
          watcher.resolve(false);
          void flush();
          break;
        }
        case 'background': {
          const { task } = event;
          setTasks(items => [...items.filter(item => item.taskId !== task.taskId), ...task.status === 'running' ? [task] : []]);
          setDetail(open => open?.taskId === task.taskId ? task : open);
          break;
        }
        case 'dialog':
          modelHeard();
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
          waitForModel();
          lastStopped = false;
          setTurnFailed(false);
          activity.clear();
          dispatchTools({ type: 'turn-start' });
          ++serial;
          report({ running: true, awaiting: false });
          void sync(false);
          // A turn that background work woke starts with its notice row (store.ts), which no live event carries.
          void readHistory();
          break;
        case 'snapshot':
          staleStream = false;
          replayRead = undefined;
          // Pi starts its reply as the request goes out, before the model wrote anything: only words end the wait.
          if (Object.values(event.blocks).some(Boolean) || Object.values(event.thinking ?? {}).some(Boolean)) modelHeard();
          setBlocks(event.blocks, event.reply, event.thinking);
          break;
        case 'thinking-delta':
          modelHeard();
          setStreaming(reply.think(event.index, event.text));
          break;
        case 'delta':
          modelHeard();
          setBlocks(parts => ({ ...parts, [event.index]: (parts[event.index] ?? '') + event.text }));
          break;
        case 'text-end': setBlocks(parts => ({ ...parts, [event.index]: event.text })); break;
        case 'activity':
          modelHeard();
          activity.set(event);
          break;
        case 'activity-end': activity.end(event.index); break;
        case 'message':
          if (event.message.role === 'assistant') {
            modelHeard();
            staleStream = false;
            setBlocks({});
          }
          // A read that ran ahead of the stream holds it already: it shows there, once.
          if (event.message.entryId === undefined || !historyView.entryIds.includes(event.message.entryId)) {
            arrivals.current.set(event.message, ++arrival.current);
            setLive(messages => [...messages, event.message]);
          }
          if (event.message.role === 'user') heard(undefined, event.message);
          break;
        case 'tool': {
          modelHeard();
          const seq = ++arrival.current;
          if (event.phase === 'start') activity.endCall(event.toolCallId);
          dispatchTools(event.phase === 'start' ? { ...event, seenAt: Date.now(), seq } : { ...event, seq });
          if (event.phase === 'end') {
            notify.current.onToolEnd?.({ toolCallId: event.toolCallId, toolName: event.toolName, isError: Boolean(event.isError),
              ...(event.output !== undefined ? { output: event.output } : {}) });
          }
          break;
        }
        case 'queue':
          setQueue({ steeringCount: event.steeringCount, followUpCount: event.followUpCount, steering: event.steering ?? [], followUp: event.followUp ?? [] });
          break;
        case 'usage': setUsage(event.usage); break;
        case 'settled':
          modelHeard();
          lastStopped = Boolean(event.aborted);
          if (settledBeforeEcho()) {
            settledAborted = Boolean(event.aborted);
            settledSeen = true;
          }
          setQueue(emptyQueue);
          activity.clear();
          dispatchTools({ type: 'turn-end' });
          setStopPending(false);
          setStopOverdue(false);
          setDialogs([]);
          if (event.aborted) stopped();
          setBlocks({});
          void sync(false);
          void readHistory();
          notify.current.onSettled?.();
          break;
        case 'notice':
          lastNotice = event.text;
          setError(event.text);
          if (current.running) setTurnFailed(true);
          break;
        case 'lost':
          activity.clear();
          failed(event.text);
          break;
      }
    }

    /** The message at the end of the conversation, `requestId`, moves on: `change`, or gone (`undefined`). */
    function mark(requestId: string, change: Partial<PendingSend> | undefined) {
      composerUpdate.current(current => current.pending?.requestId === requestId
        ? { ...current, pending: change && { ...current.pending, ...change } } : current);
    }

    /**
     * The session's send queue (send-queue.ts) goes out one message at a time, in the order the user sent them: the first
     * not yet sent, once every one before it reached the host and the message at the end of the conversation is taken.
     * It goes as the session takes it now (pending-send.ts deliveryFor) and runs again whenever that may have changed:
     * a status read, a turn's end, the connection back, an echo. A prompt stands at the end of the conversation while it
     * goes; a steer or follow-up stays in the queue until its echo.
     */
    async function flush() {
      if (closed || opening || flushing || streamFailed || retryInFlight || unavailable || !leased) return;
      const entry = nextToSend(outbox.list(id));
      const end = pendingNow.current;
      if (!entry || (end && end.phase !== 'sent')) return;
      const requestId = entry.requestId;
      if (echoed.has(requestId)) {
        outbox.remove(id, requestId);
        return void flush();
      }
      const mode = deliveryFor(entry, { running: current.running, awaiting: current.awaiting });
      if (mode === 'wait') return;
      const delivery = mode === 'prompt' ? undefined : mode;
      flushing = true;
      outbox.update(id, requestId, { state: 'sending' });
      if (!delivery) composerUpdate.current(now => now.pending ? now : { ...now, pending: fromQueued(entry, drafts.get(requestId)) });
      // Back in the queue: the message at the end of the conversation leaves it.
      const requeue = (change: Partial<QueuedMessage>) => {
        outbox.update(id, requestId, { state: 'held', ...change });
        if (!delivery) mark(requestId, undefined);
      };
      let next = true;
      try {
        await send(entry.text, entry.images, delivery, delivery ? undefined : entry.editOf,
          { id: requestId, ...(entry.went && { retry: true as const }) });
        if (echoed.has(requestId) || !delivery) outbox.remove(id, requestId);
        else outbox.update(id, requestId, { state: 'delivered', went: undefined });
        if (!delivery) took(requestId);
      } catch (failure) {
        if (echoed.has(requestId)) outbox.remove(id, requestId);
        else if (failure instanceof AnswerLost) requeue({ went: mode });
        else if (failure instanceof HostUnavailable || streamFailed || closed) requeue({});
        // Refused into the running turn: it goes once the session is idle. Nothing ran under its request ID.
        else if (failure instanceof TurnRefused) requeue({ afterTurn: true, went: undefined });
        // The session moved on since it was read: it goes as the session takes it now.
        else if (failure instanceof StateChanged) requeue({ went: undefined });
        else {
          next = false;
          const unknown = failure instanceof CommandOutcomeUnknown;
          if (delivery) outbox.update(id, requestId, unknown ? { state: 'unknown' } : { state: 'failed', error: errorText(failure) });
          else {
            outbox.remove(id, requestId);
            mark(requestId, unknown ? { phase: 'unknown' } : { phase: 'failed', error: errorText(failure) });
          }
        }
      } finally { flushing = false; }
      if (next) void flush();
    }

    /** The host took the prompt: it stays at the end of the conversation without a state until its echo. */
    function took(requestId: string) {
      waitForModel();
      if (echoed.has(requestId)) return;
      mark(requestId, { phase: 'sent' });
      if (settledFor === requestId) void readHistory();
    }

    /** The host took a prompt of this page's, or its turn started: the model is waited for, unless it answered already. */
    function waitForModel() {
      if (!heardModel.current) setWaitingSince(since => since ?? Date.now());
    }

    /** The model's own first frame of the turn (or the turn's end): nothing is waited for any more. */
    function modelHeard() {
      heardModel.current = true;
      setWaitingSince(undefined);
    }

    async function send(text: string, images: ImageAttachment[], delivery?: DeliveryMode, editOf?: string, request?: { id: string; retry?: true }) {
      lastNotice = '';
      if (!delivery) heardModel.current = false;
      // A watch that cannot connect has taken the session's link down (failed()): the message waits for the connection.
      try { await watch(); } catch (failure) { throw new HostUnavailable(errorText(failure), { cause: failure }); }
      if (closed || !watcher) throw new Error('会话已切换或断开。');
      // A resend of an unknown outcome is not checked: if it ran, the session moved on.
      if (!request?.retry && (current.awaiting || current.running !== Boolean(delivery))) throw new StateChanged('会话状态已变化，请核对后重试。');
      // 「从此处编辑」 shows the session as it continues; a refused send puts the replaced messages back.
      const before = historyView;
      if (editOf !== undefined) {
        ++historyRead;
        historyView = historyBefore(historyView, editOf);
        setHistory(historyView);
        setLive([]);
      }
      try {
        await call(transport, 'send', { ...address, watch: watcher.token, text, images, delivery, editOf,
          ...(request && { requestId: request.id }), ...(request?.retry && { retry: true as const }) });
      } catch (failure) {
        if (editOf !== undefined && !closed && !(failure instanceof CommandOutcomeUnknown)) {
          historyView = before;
          setHistory(before);
          // Messages of the last turn not yet in that view come back with the workstation's history.
          void readHistory();
        }
        throw failure;
      } finally { if (!closed) void sync(false); }
    }

    const unsubscribe = transport.onEvent(receive);
    document.addEventListener('visibilitychange', onVisibility);
    const onPageShow = (event: PageTransitionEvent) => wake(event.persisted);
    const onFocus = () => wake(false);
    const onOnline = () => wake(true);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('pagehide', away);
    window.addEventListener('blur', away);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    const unsubscribeQueue = subscribeConnection(() => {
      if (connectionSnapshot().down) return;
      if (historyStale && !streamFailed && !retryInFlight) void readHistory();
      void flush();
    });
    const opened = sync();
    void readHistory().then(async () => {
      const value = await opened;
      if (closed || opening) return;
      if (value && watched(value) && !watcher && !streamFailed && !suspended) void watch().catch(() => undefined);
      void flush();
    });
    // The status while the page is visible; a hidden page reads nothing (poll.ts).
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && syncDue()) void sync();
    }, 2_500);

    api.current = {
      send,
      flush,
      took,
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
        // The watch may look connected and be dead: a refresh watches again too.
        const watched = await rewatch();
        const loaded = await readHistory();
        return Boolean(await sync()) && loaded && watched;
      },
      idle: () => !current.running && !current.awaiting,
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
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('pagehide', away);
      window.removeEventListener('blur', away);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      unsubscribeQueue();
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
  // The session's send queue (send-queue.ts): what waits to reach the host or to be taken in, kept across a reload.
  const outbox = sendQueue();
  const queuedMessages = useSyncExternalStore(outbox.subscribe, () => outbox.list(id));
  // The connection bar's count brings this list into view when its oldest message is this session's.
  const queuePanel = useRef<HTMLElement>(null);
  useEffect(() => {
    const show = () => {
      if (!outbox.takeReveal(id)) return;
      queuePanel.current?.scrollIntoView({ block: 'nearest' });
      queuePanel.current?.focus({ preventScroll: true });
    };
    show();
    return outbox.onReveal(() => requestAnimationFrame(show));
  }, [outbox, id]);
  const offline = useSyncExternalStore(subscribeConnection, () => connectionSnapshot().down) || retrying || Boolean(streamError);
  const canCompose = !unavailable && !session.archived && !loading && !status.awaiting && !attaching && !stopping &&
    !stopPending && !resuming && !sessionOptions.saving;
  const canSubmit = canCompose && !retrying && !streamError;
  // A message can always be sent: what cannot go at once waits in the queue, in order.
  const free = !pending && !queuedMessages.length;
  const canSend = canCompose && !status.running;
  const canFork = canSubmit && !status.running && leaseKnown && !dialogs.length && free;
  const canDeliver = canCompose && status.running;
  const hasDraft = Boolean(draft.trim() || attachments.length || references.length);
  // The page's own commands (slash-commands.ts): /new and /model act here, /compact goes as the message it is — the host
  // compacts a Pi session on it (adapters/pi.ts) and Claude Code reads it itself.
  const ownCommands = paletteCommands([], { canCreate: Boolean(onNewSession) });
  const clearDraft = () => updateComposer(current => ({ ...current, draft: '' }));
  function runCommand(name: BuiltinCommand['name']) {
    if (name === 'compact') { void submit(undefined, '/compact'); return; }
    clearDraft();
    if (name === 'new') { onNewSession?.(); return; }
    const picker = composerForm.current?.querySelector<HTMLButtonElement>('[data-picker="model"]');
    if (!picker || picker.disabled) toast('现在不能切换模型，请等会话空闲后再试。');
    else picker.click();
  }
  /** `command`: a message the palette sends in place of the draft (/compact typed out and chosen with Enter). */
  async function submit(delivery?: DeliveryMode, command?: string) {
    const body = command ?? draft;
    const attached = attachments.length > 0 || references.length > 0;
    const own = builtinDraft(body, ownCommands);
    if (own && own.name !== 'compact' && !attached) { runCommand(own.name); return; }
    if (own?.name === 'compact') {
      if (delivery || status.running) {
        setError('当前回复结束后才能压缩上下文。');
        return;
      }
      // An attachment would become the compaction's instructions, or turn it into a prompt (a picture): it stays here.
      if (attached) {
        setError('压缩上下文不能带附件或记忆引用：请先移除它们，或改成普通消息发送。');
        return;
      }
      // A session whose runtime refuses /compact (a restricted profile, the workflow-author session) would stop on it.
      const refused = await menus.compactRefusal();
      if (refused) {
        setError(`此会话不能压缩上下文：${refused}`);
        return;
      }
    }
    if (!(delivery ? canDeliver : canSend && !noModels && !switching) || (command === undefined && !hasDraft) || !api.current || sessionOptions.savingRef.current) return;
    const sent = { draft, attachments, references, editing: delivery ? undefined : editing };
    const text = composeMessage(body, attachments, references);
    if (text.length > messageLimit) {
      setError('消息超过 100,000 字符，请缩短草稿或移除记忆引用。');
      return;
    }
    const images: ImageAttachment[] = attachments.flatMap(item => item.kind === 'image' ? [item.image] : []);
    const requestId = randomUuid();
    const restore: PendingDraft = { draft: sent.draft, attachments: sent.attachments, references: sent.references,
      ...(sent.editing !== undefined && { editing: sent.editing }) };
    // Straight out, at the end of the conversation (no queue shown): a message to the idle session, nothing before it.
    const direct = !delivery && free && !offline && canSubmit;
    // The message leaves the composer at once.
    updateComposer(current => ({
      ...current,
      draft: current.draft === sent.draft ? '' : current.draft,
      attachments: current.attachments === sent.attachments ? [] : current.attachments,
      references: current.references === sent.references ? [] : current.references,
      editing: current.editing === sent.editing ? undefined : current.editing,
      ...(direct && { pending: { requestId, text, images, phase: 'sending' as const, restore,
        ...(sent.editing !== undefined && { editOf: sent.editing }) } }),
    }));
    follow.current = true;
    setError('');
    setPaused(false);
    if (direct) return go({ requestId, text, images, phase: 'sending', restore, ...(sent.editing !== undefined && { editOf: sent.editing }) });
    drafts.set(requestId, restore);
    outbox.add({ session: id, requestId, text, images, kind: delivery ?? 'prompt', state: 'held',
      ...(sent.editing !== undefined && { editOf: sent.editing }) });
    void api.current.flush();
  }

  /** Why the main session cannot take a 转话 now, else nothing. */
  function relayRefusal(): string | undefined {
    return !api.current || !(status.running ? canDeliver : canSend && !noModels && !switching) ? '主会话现在不能发送消息。' : undefined;
  }

  /**
   * 转话 from a Claude sub-agent's panel (pi-web relayToClaudeSubagent): `text` goes as the main session's own message — a
   * steer into the turn running, else its next prompt — the composer's draft left as it is. Answers why it did not go.
   */
  function relay(text: string): string | undefined {
    const delivery: DeliveryMode | undefined = status.running ? 'steer' : undefined;
    const notReady = relayRefusal();
    if (notReady || !api.current) return notReady;
    const requestId = randomUuid();
    const restore: PendingDraft = { draft: text, attachments: [], references: [] };
    follow.current = true;
    setError('');
    if (!delivery && free && !offline && canSubmit) {
      const message: PendingSend = { requestId, text, images: [], phase: 'sending', restore };
      updateComposer(current => ({ ...current, pending: message }));
      void go(message);
      return;
    }
    drafts.set(requestId, restore);
    outbox.add({ session: id, requestId, text, images: [], kind: delivery ?? 'prompt', state: 'held' });
    void api.current.flush();
  }

  /** Sends `message`, the prompt at the end of the conversation; offline, or refused into a turn, it joins the queue. */
  async function go(message: PendingSend) {
    if (!api.current) return;
    const { requestId, text, images, editOf } = message;
    const mark = (change: Partial<PendingSend>) =>
      updateComposer(current => current.pending?.requestId === requestId ? { ...current, pending: { ...current.pending, ...change } } : current);
    const requeue = (change: Partial<QueuedMessage>) => {
      drafts.set(requestId, message.restore);
      outbox.add({ session: id, requestId, text, images, kind: 'prompt', state: 'held', ...(editOf !== undefined && { editOf }), ...change });
      updateComposer(current => current.pending?.requestId === requestId ? { ...current, pending: undefined } : current);
    };
    try {
      await api.current.send(text, images, undefined, editOf, { id: requestId });
      if (api.current) api.current.took(requestId);
      // The view went meanwhile (a tab switch): the next one's history read or live echo takes the message from there.
      else if (!echoed.has(requestId)) mark({ phase: 'sent' });
    } catch (failure) {
      // Its echo came before the answer was lost: it went.
      if (echoed.has(requestId)) return;
      // The connection went while it was sent: it waits in the queue, and goes again with the same request ID (the
      // host runs it once) when its answer was lost on the way back.
      if (failure instanceof AnswerLost) requeue({ went: 'prompt' });
      else if (failure instanceof HostUnavailable) requeue({});
      // A turn started meanwhile: it goes as the session takes it once the queue reaches it.
      else if (failure instanceof TurnRefused) requeue({ afterTurn: true });
      else if (failure instanceof StateChanged) requeue({});
      // Whether it ran is read back from the history (刷新核对).
      else if (failure instanceof CommandOutcomeUnknown) mark({ phase: 'unknown' });
      else mark({ phase: 'failed', error: errorText(failure) });
      void api.current?.flush();
    }
  }

  /**
   * 「重试」: the message at the end of the conversation goes again as a new request (the host may have answered the first
   * one); while a turn runs it goes through the queue, as a steer.
   */
  function retry() {
    if (!pending || (pending.phase !== 'failed' && pending.phase !== 'unknown')) return;
    const requestId = randomUuid();
    if (status.running || offline || !canSubmit) {
      drafts.set(requestId, pending.restore);
      outbox.add({ session: id, requestId, text: pending.text, images: pending.images, kind: status.running ? 'steer' : 'prompt', state: 'held',
        ...(!status.running && pending.editOf !== undefined && { editOf: pending.editOf }) });
      updateComposer(current => current.pending?.requestId === pending.requestId ? { ...current, pending: undefined } : current);
      void api.current?.flush();
      return;
    }
    const message: PendingSend = { ...pending, requestId, phase: 'sending', error: undefined, checked: undefined };
    updateComposer(current => current.pending?.requestId === pending.requestId ? { ...current, pending: message } : current);
    void go(message);
  }
  const canRetry = Boolean(pending) && canCompose && (status.running || !noModels);

  /** 「改后重发」: the message at the end of the conversation goes back into the composer (pending-send.ts restoreDraft). */
  function restore() {
    if (!pending) return;
    updateComposer(current => current.pending?.requestId === pending.requestId
      ? { ...restoreDraft(current, pending.restore, pending.phase === 'unknown'), pending: undefined } : current);
    setError('');
    input.current?.focus({ preventScroll: true });
    void api.current?.flush();
  }

  /** 「撤销」 a queued message not sent yet; 「编辑」 puts it back into the composer as well. */
  function dropQueued(shown: QueuedMessage, recall: boolean) {
    const entry = takeBack(outbox.list(id), shown.requestId);
    if (!entry) {
      setError('这条已开始发送，不能撤销。');
      return;
    }
    outbox.remove(id, entry.requestId);
    if (recall) {
      updateComposer(current => restoreDraft(current, drafts.get(entry.requestId) ?? draftOf(entry), entry.state === 'unknown' || Boolean(entry.went)));
      input.current?.focus({ preventScroll: true });
    }
    drafts.delete(entry.requestId);
    void api.current?.flush();
  }

  /** 「重试」 a refused queued message: a new request in its place. */
  function retryQueued(entry: QueuedMessage) {
    if (entry.state !== 'failed') return;
    const requestId = randomUuid();
    const draft = drafts.get(entry.requestId);
    if (draft) drafts.set(requestId, draft);
    outbox.update(id, entry.requestId, { requestId, state: 'held', error: undefined, went: undefined });
    void api.current?.flush();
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
    if (adding.current || attaching) {
      setError('正在添加附件，文件未加入，请稍后再添加。');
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
      // The read found no echo of a message whose outcome was unknown (it would have left), and the session runs no turn
      // that could still take it in: it did not go. While a turn runs it stays unknown; an echo still takes it after.
      if (api.current?.idle()) {
        updateComposer(current => current.pending?.phase === 'unknown'
          ? { ...current, pending: { ...current.pending, phase: 'failed', checked: true, error: '历史里没有这条消息，确认后可重试。' } } : current);
        for (const entry of outbox.list(id)) {
          if (entry.state === 'unknown') outbox.update(id, entry.requestId, { state: 'failed', error: '历史里没有这条消息，确认后可重试。' });
        }
      }
      void sessionOptions.refresh();
    }
  }

  // The history refreshes by pulling past its top (wheel, trackpad or touch), as the session list does — on a phone past
  // its bottom, the newest end, as its top loads older rows — or by the connection bar's 「立即重试」 for a lost stream.
  // Not while a message is being sent: an edit's view continues from before the message until the turn settles.
  const historyReady = !loading && !paging && !sending;
  const canRefresh = historyReady && !retrying && !refreshing;
  function refreshHistory() {
    setRefreshing(true);
    void refresh().finally(() => setRefreshing(false));
  }
  const historyPull = usePullRefresh(canRefresh && !phone, refreshHistory);
  // A read may finish before a finger that is already pulling lifts; only the release can start another read.
  const historyPullUp = usePullUpRefresh(historyReady && phone, () => { if (canRefresh) refreshHistory(); });
  const historyConnecting = phone && retrying && !distant;
  function retryHistory() {
    setReadFailure(undefined);
    setLoading(true);
    void refresh();
  }
  useEffect(() => { if (history !== empty) keepHistory(`${key}:${id}`, history); }, [history, key, id]);
  // A lost live connection (streamError, set while the pane's own retries run and after they ran out) is the page's
  // connection bar's to say (ConnectionBar.tsx), not this pane's: the pane reports it as its `session` link, and the bar's
  // 「立即重试」 runs the pane's refresh — also between its own tries — unless the history is busy otherwise.
  const retryStream = useRef<() => void>(undefined);
  retryStream.current = () => { if (!loading && !refreshing && !paging && !sending) refreshHistory(); };
  const streamLink = useRef<ConnectionLink>(undefined);
  useEffect(() => {
    const link = connectionLink('session', () => retryStream.current?.());
    streamLink.current = link;
    return () => link.dispose();
  }, []);
  useEffect(() => {
    if (streamError) streamLink.current?.down(streamError);
    else streamLink.current?.up();
  }, [streamError]);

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
  // New rows or a new reply while the thread is read further up mark 「回到最新消息」.
  const tail = history.entryIds.length + live.length + (streamed ? 1 : 0);
  const lastTail = useRef(tail);
  useEffect(() => {
    if (tail > lastTail.current && !follow.current) setUnseen(true);
    lastTail.current = tail;
  }, [tail]);
  function measureDistance(el: HTMLElement) {
    const far = el.scrollHeight - el.scrollTop - el.clientHeight > el.clientHeight / 4;
    setDistant(far);
    if (!far) setUnseen(false);
  }
  function jumpToLatest() {
    const el = thread.current;
    if (!el) return;
    follow.current = true;
    setUnseen(false);
    el.scrollTo({ top: el.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }
  const messages = [...history.messages, ...live];
  // A phone writes a message's time only ten minutes or more after the one before (polyforge#318).
  const quiet = phone ? quietTimes(messages) : undefined;
  const pendingText = pending?.text;
  const pendingMessage = useMemo<Message>(() => ({ role: 'user', text: pendingText ?? '' }), [pendingText]);
  const harness = session.harness === 'pi' ? 'pi' : harnessLabel(session.harness);
  const state = status.awaiting ? '等待权限或输入' : status.running ? '运行中' : paused ? '已暂停' : '空闲';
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
  // The open detail's card, live or saved: its call's arguments, and — for a sub-agent no background task reports on (a
  // foreground one, one that already ended) — its status as the card has it.
  // The card's latest run: a sub-agent woken after its end runs again in a later turn.
  const detailCard = detail?.toolKey ? (tools.current.get(detail.toolKey) ?? tools.previous.findLast(run => run.key === detail.toolKey)
    ?? history.tools.findLast(tool => tool.key === detail.toolKey)) : undefined;
  const cardStatus = detailCard?.agent?.status;
  const shownDetail = detail?.kind === 'agent' && detail.status === 'running' && !tasks.some(task => task.taskId === detail.taskId) && cardStatus
    ? { ...detail, status: cardStatus } : detail;
  // Steers and follow-ups the runtime holds that another page sent: the host lists them without their request IDs.
  const fromHere = (kind: 'steer' | 'followUp') => queuedMessages.filter(entry => entry.state === 'delivered' && entry.kind === kind).length;
  const elsewhere = status.running
    ? Math.max(0, queue.steeringCount - fromHere('steer')) + Math.max(0, queue.followUpCount - fromHere('followUp')) : 0;
  // On a phone no key sends: Enter breaks the line and the buttons name no key (owner 2026-12-05).
  const sendShortcut = phone ? undefined : sendKey === 'modifier' ? 'Ctrl/⌘+Enter' : 'Enter';
  const sendKeys = phone ? undefined : sendKey === 'modifier' ? 'Control+Enter Meta+Enter' : 'Enter';
  const keyed = (title: string, key?: string) => key ? `${title}（${key}）` : title;
  const followUpKeys = !phone ? 'Alt+Enter' : undefined;
  // A tailnet host by its first label; the full name and the working directory in the title (owner 2026-12-03).
  const place = sessionPlace(location, session.cwd, harness);
  // Before the first message the Harness can still change: the conversation then starts in a session of the other one.
  const unstarted = !loading && readFailure === undefined && !history.hasMore && !messages.length && !streamed && !status.running && !status.awaiting && !pending;
  // While the chip moves this tab to another Harness, a send would start the session being left (and deleted).
  const switching = unstarted && Boolean(harnessChoice?.busy);
  const actions = <div className="session-send-group">
    <div className="session-actions">
      {/* Only while a turn runs, as pi-web's ChatInput: a steer goes into the turn, a follow-up after it. */}
      {!session.archived && status.running && !status.awaiting && <>
        <button type="button" className="session-turn session-steer" title={keyed('在当前回复及其工具调用完成后送达', sendShortcut)}
          aria-keyshortcuts={sendKeys} disabled={!canDeliver || !hasDraft} onClick={() => void submit('steer')}>引导</button>
        <button type="button" className="session-turn session-followup" aria-keyshortcuts={followUpKeys}
          title={keyed('这一轮结束后发送', followUpKeys)}
          disabled={!canDeliver || !hasDraft} onClick={() => void submit('followUp')}>排队</button>
      </>}
      {needsConfirmation && !session.archived
        ? <button type="button" className="primary session-command session-send" aria-label="发送" disabled><SessionIcon name="send" /></button>
        : showStop ? stopButton
        : !session.archived && <button type="submit" className="primary session-command session-send" aria-label="发送"
          title={keyed('发送', sendShortcut)}
          aria-keyshortcuts={sendKeys} disabled={!canSend || !hasDraft || noModels || switching}><SessionIcon name="send" /></button>}
      {!session.archived && !showStop && !needsConfirmation && (paused || resumeFailed) && <button type="button"
        className="session-plain session-resume" title="重新连接运行时并回到空闲"
        disabled={loading || retrying || resuming || sending || status.awaiting || sessionOptions.saving}
        onClick={() => void resume()}><SessionIcon name="refresh" />{resuming ? '恢复中…' : '恢复'}</button>}
    </div>
  </div>;

  const actionsLocked = !canFork || forkPhase === 'submitting';
  // One value for every user row's 「从此处编辑」 and 「新会话」 (SessionMessage.tsx MessageLocks).
  // The host refuses an edit while background work runs (its stop would end that work): the button says so beforehand.
  const backgroundWork = tasks.length > 0;
  const messageLocks = useMemo(() => ({ edit: actionsLocked || Boolean(pending) || backgroundWork, fork: actionsLocked || Boolean(fork),
    ...(backgroundWork && { editWhy: '后台任务还在运行，从此处编辑会结束它们；等它们结束后再编辑。' }) }), [actionsLocked, pending, fork, backgroundWork]);
  const composerOpen = !unavailable && (!session.archived || status.running);
  const composerForm = useRef<HTMLFormElement>(null);
  const menus = useComposerMenus({ transport, connectionKey: key, sessionId: id, draft, input, enabled: composerOpen && !session.archived,
    canCreate: Boolean(onNewSession), phone, run: runCommand });
  // The box holds only the textarea and 发送/停止 (with 引导 / 排队 while a turn runs); 添加附件, the pickers and the
  // context use sit in the row under it, the place and the state above it.
  const textarea = <textarea ref={inputRef} aria-label="消息" rows={1} value={draft} onChange={event => {
    const text = event.target.value;
    updateComposer(current => ({ ...current, draft: text }));
    menus.onInput(event.target);
  }} onSelect={event => menus.onCaret(event.currentTarget)} onPaste={event => {
    const files = pastedFiles(event.clipboardData);
    if (!files.length) return;
    if (!event.clipboardData.getData('text/plain')) event.preventDefault();
    void addAttachments(files);
  }} onKeyDown={event => {
    // An open 「/」 or 「@」 menu takes its keys first (ComposerMenus.tsx).
    if (menus.onKeyDown(event)) return;
    // Never send while an input method is still composing text, nor from a phone's keyboard.
    if (phone || event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const modifier = event.ctrlKey || event.metaKey;
    const followUp = event.altKey && !modifier;
    if (followUp ? !status.running : event.altKey || modifier !== (sendKey === 'modifier')) return;
    event.preventDefault();
    if (event.repeat) return;
    void submit(status.running ? (followUp ? 'followUp' : 'steer') : undefined);
  }} placeholder={status.running && !status.awaiting
    // Short enough for one line beside 引导, 排队 and 停止 on a 360 px phone (owner 2026-12-03).
    ? session.harness === 'pi' ? '引导或排队消息…' : '输入以引导…'
    // pi-web's words (owner 2026-12-05): both menus are there whenever the box is idle. A phone's box (360–412 px) shows
    // them whole only in their short form.
    : phone ? '消息… / 命令，@ 文件' : '消息…输入 / 使用命令，输入 @ 查找文件'} maxLength={messageLimit} />;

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
      final={final} quietTime={quiet?.has(message)} actions={messageActions}
      edit={user ? editing === entryId ? 'editing' : 'ready' : undefined}
      fork={user && onFork ? fork?.phase === 'submitting' && fork.entryId === entryId ? 'busy' : 'ready' : undefined} />;
  }

  /** The sent message's state under it, with what can be done about it (pending-send.ts). */
  function pendingLine(sent: PendingSend) {
    const line = pendingStatus(sent);
    if (!line) return undefined;
    const settled = sent.phase === 'failed' || sent.phase === 'unknown';
    return <div className="session-message-status" role={line.alert ? 'alert' : 'status'} data-phase={sent.phase}>
      <span>{line.text}</span>
      {/* An unknown outcome is read back first: a retry could run it twice. */}
      {sent.phase === 'unknown' && <button type="button" className="session-link" disabled={!canRefresh} onClick={refreshHistory}>刷新核对</button>}
      {sent.phase === 'failed' && <button type="button" className="session-link" disabled={!canRetry} onClick={retry}>重试</button>}
      {settled && <button type="button" className="session-link" onClick={restore}>改后重发</button>}
    </div>;
  }

  /**
   * A turn's head, pi-web's small line over a reply (no avatar, owner 2026-12-03): the harness and its model, 「pi/glm-5.3」;
   * while the turn's reply streams, its estimated tokens and rate beside them.
   */
  function renderHead(model?: ModelRef, streaming = false) {
    const shown = model && modelDisplay(catalogModels, model);
    return <div className="session-turn-head">
      <h2>{harness}{shown && <span className="session-model-name" title={shown.title}>/{shown.name}</span>}</h2>
      {streaming && <StreamRate reply={reply} activity={activity} />}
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

  const Root = landmark === 'main' ? 'main' : 'section';
  const Title = landmark === 'main' ? 'h1' : 'h2';
  return <ShowThinking.Provider value={showThinking}><Root className="session-view" aria-label={label} data-rail={turns.length > 0 || undefined}>
    <Title className="session-sr-only">{session.title}</Title>
    <div className="session-transcript-frame">
      <section ref={thread} className="session-thread" aria-label="会话历史" {...(phone ? historyPullUp.handlers : historyPull.handlers)} onScroll={event => {
        const el = event.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        measureDistance(el);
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
        {!phone && <div className="shell-pull" aria-hidden="true" data-refreshing={refreshing || undefined}
          style={{ '--pull': refreshing ? 1 : historyPull.pull } as CSSProperties}>
          <span className="shell-pull-bar" /><small>{refreshing ? '正在刷新…' : '继续下拉刷新'}</small>
        </div>}
        <span className="session-sr-only" role="status">{refreshing ? '正在刷新历史' : historyConnecting ? '正在连接会话' : ''}</span>
        <div className="session-transcript">
          {history.hasMore && (history.before
            ? <button ref={setOlderSentinel} className="session-plain session-older" type="button" disabled={paging}
              onClick={() => void api.current?.older()}>{paging ? '正在读取更早记录…' : '加载更早记录'}</button>
            : <p className="history-note">仅显示最近历史，更早记录暂不可见。</p>)}
          {readFailure !== undefined ? <HistoryFailure reason={readFailure} onRetry={retryHistory} />
            : loading && !cached ? <HistorySkeleton />
            : loading ? null
            : !messages.length && !streamed && (history.tools.length || history.hasMore
              ? <p className="history-note">暂无文本消息</p>
              : <p className="session-empty-note">开启一段新对话。</p>)}
          <AgentDetailContext.Provider value={openAgent}>
          <WorktreeActionsContext.Provider value={worktreeActions}>
          <MessageLocks.Provider value={messageLocks}>
          <FileLinkProvider value={fileLinks.open}>
          <HistoryImageSession.Provider value={id}>
          <SessionTools runs={tools} history={history} live={live} arrivals={arrivals.current} renderMessage={renderMessage} renderHead={renderHead}
            replying={replying}
            streamed={streamed ? <StreamingMessage key="streamed" reply={reply} sessionId={id} onError={setError} onGrow={followReply} />
              : undefined}
            // A prompt the Harness has not echoed yet stands after the transcript: the at-work line goes under it.
            runtimeModel={runtimeModel} working={working && !pending} activity={pending ? undefined : activity} waitingSince={waitingSince}
            running={status.running || Boolean(streamed) || replying} interrupted={paused || turnFailed} foldKey={positionKey} reveal={reveal?.key}
            background={backgroundAgents} onLocate={key => setReveal({ key })} />
          {pending && <MessageRow key={`pending-${pending.requestId}`} value={pendingMessage} sessionId={id} onError={setError}
            pending={{ phase: pending.phase, images: pending.images, status: pendingLine(pending) }} />}
          {pending?.phase === 'sent' && <WorkingLine activity={activity} working waitingSince={waitingSince} />}
          </HistoryImageSession.Provider>
          </FileLinkProvider>
          </MessageLocks.Provider>
          </WorktreeActionsContext.Provider>
          </AgentDetailContext.Provider>
        </div>
      </section>
      <button type="button" className="session-jump-latest" aria-label="回到最新消息" title="回到最新消息" data-shown={distant || undefined}
        tabIndex={distant ? undefined : -1} aria-description={distant && unseen ? '有新消息' : undefined} onClick={jumpToLatest}>
        <SessionIcon name="output" />{unseen && <span className="session-jump-unseen" aria-hidden="true" />}</button>
      {phone && <div className="shell-pull" data-edge="bottom" aria-hidden="true" data-refreshing={refreshing || historyConnecting || undefined}
        style={{ '--pull': refreshing || historyConnecting ? 1 : historyPullUp.pull } as CSSProperties}>
        <small>{refreshing ? '正在刷新…' : historyConnecting ? '连接中…' : historyPullUp.pull >= 1 ? '松开刷新' : '继续上拉刷新'}</small><span className="shell-pull-bar" />
      </div>}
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
      {shownDetail && <SessionRunningDetail key={shownDetail.taskId} transport={transport} connectionKey={key} sessionId={id}
        harness={session.harness} task={shownDetail} args={detailCard?.args} result={detailCard?.agent?.result}
        // A foreground agent's call holds the turn until it ends: the host moves it to the background before a 转话.
        relay={session.harness === 'claude' ? { send: relay, ready: relayRefusal, ...(shownDetail.status === 'running' && detailCard?.agent
          && detailCard.agent.background !== true ? { foreground: true as const } : {}) } : undefined} onClose={() => setDetail(undefined)} onOpenCard={card => { setDetail(undefined); setReveal({ key: card }); }} />}
    </div>
    <div className="session-dock"><div className="session-dock-column">
      <div className="session-notices">
        <SendQueueList ref={queuePanel} entries={queuedMessages} elsewhere={elsewhere} canRefresh={canRefresh}
          context={{ running: status.running, awaiting: status.awaiting, offline,
            blocked: pending?.phase === 'sending' ? 'sending' : pending && pending.phase !== 'sent' ? 'needs-user' : undefined }}
          onCancel={entry => dropQueued(entry, false)} onRecall={entry => dropQueued(entry, true)} onRetry={retryQueued}
          onCheck={refreshHistory} />
        {error && <p className="session-notice" role="alert">{error}</p>}
        {fileLinks.notice}
        {sessionOptions.error && <p className="session-notice" role="alert">{sessionOptions.error}</p>}
        {forkPhase === 'submitting' && <p className="session-notice" role="status">正在创建新会话…</p>}
        {forkPhase === 'unknown' && <div className="session-notice session-notice-action" role="alert">{forkUnknownText}
          {onForgetFork && <button type="button" className="session-link" onClick={onForgetFork}>已核对</button>}</div>}
        {editing && !session.archived && <div className="session-notice session-notice-action" role="status">从此处编辑：发送后替换这条消息及之后的对话。
          <button type="button" className="session-link" disabled={sending} onClick={cancelEdit}>取消编辑</button></div>}
        {stopPending && status.running && <p className="session-notice" role="status">已发起停止，等待主机确认。</p>}
        {stopOverdue && status.running && <p className="session-notice" role="status">主机尚未确认停止，会话仍在运行。</p>}
        {dialogs.map(request => <DialogCard key={`${request.watch}:${request.dialog.id}`} request={request} session={session.title} onAnswer={value => answer(request, value)} />)}
        {status.awaiting && !dialogs.length && <p className="session-notice" role="status">正在等待输入请求；未显示时可在此停止。</p>}
        {unavailable && <p className="muted">{unavailable}</p>}
        {session.archived && (readOnly ? <div className="session-notice session-notice-action" role="note">
          工作空间「{readOnly.workspace}」{readOnly.removedWorkspaceLabel}，此会话只读：可以查看、复制消息，或另起新会话继续。
          {readOnly.onContinue && <button type="button" className="session-link" disabled={loading}
            onClick={() => readOnly.onContinue!(continuation(session, readOnly.workspace, readOnly.removedWorkspaceLabel, messages))}>另起新会话继续</button>}
        </div> : <p className="muted">已归档会话不可发送消息。</p>)}
      </div>
      <div className="session-meta" data-place={showLocation || undefined}>
        {showLocation ? <span className="session-location">
          <SessionIcon name="computer" />
          <span title={place.title}>{place.text}</span>
          <span className="session-sr-only">{ready ? '实时事件已连接' : '主机 API'}</span>
        </span> : <span className="session-sr-only">{ready ? '实时事件已连接' : '主机 API'}</span>}
        <SessionState word={unavailable ? '只读' : needsConfirmation ? '待你确认' : state} tone={tone} />
        <SessionBackground items={runningWork(tools, history.tools, tasks)} onOpen={key => setReveal({ key })}
          onDetail={taskId => setDetail(tasks.find(task => task.taskId === taskId))}
          onGone={() => (input.current ?? summaryToggle.current)?.focus({ preventScroll: true })} />
        {needsConfirmation && showStop && !session.archived && stopButton}
        <button ref={summaryToggle} className="session-plain" type="button" aria-expanded={summaryOpen} aria-controls={summaryId}
          onClick={() => setSummaryOpen(open => !open)}>{summaryOpen ? '收起总结' : '总结'}</button>
        {feedback && <button className="session-plain" type="button" onClick={() => feedback({ workspace: session.workspace ?? undefined,
          chat: () => recentConversation(messages) })}>反馈</button>}
      </div>
      <SessionSummary id={summaryId} open={summaryOpen} messages={messages} history={history} cwd={session.cwd} location={location} />
      {composerOpen && <form ref={composerForm} className="session-composer" data-running={status.running && !needsConfirmation || undefined}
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
          {menus.menu}
          <SessionAttachments value={attachments} disabled={attaching} busy={attaching}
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
                <button type="button" aria-label={`移除记忆引用 ${item.title}`} title="移除记忆引用"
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
  </Root></ShowThinking.Provider>;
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

/** The conversation a report may carry when the user ticks it: the latest messages' words, oldest first. */
function recentConversation(messages: readonly Message[]): string {
  return messages.filter(message => message.text.trim()).slice(-20)
    .map(message => `${message.role}: ${sentAttachments(message.text).text.trim()}`).join('\n\n');
}

function excerpt(text: string, limit: number) {
  const characters = Array.from(text.trim().replace(/\s+/g, ' '));
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : characters.join('');
}

/** The draft a new session continues a read-only one with: its title and gist (first and latest request, latest reply). */
function continuation(session: Session, workspace: string, removedWorkspaceLabel: string, messages: readonly Message[]): string {
  const first = messages.find(message => message.role === 'user' && message.text.trim());
  const latest = messages.findLast(message => message.role === 'user' && message.text.trim());
  const reply = messages.findLast(message => message.role === 'assistant' && message.text.trim());
  return [`继续之前的会话「${session.title}」（工作空间「${workspace}」${removedWorkspaceLabel}，原会话只读）。要点：`,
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
      {location && <><dt>项目范围</dt><dd>{location.project || '对话'}</dd></>}
      <dt>工作目录</dt><dd>{cwd || '未报告'}</dd>
    </dl>
  </section>;
}

