import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import type { BackgroundTask, ContextUsage, ModelRef } from '@polyforge/contract';
import { hostBackground, onHostBackground } from '../kit/background-store.ts';
import { connectionSnapshot, subscribeConnection } from '../kit/connection-status.ts';
import { AnswerLost, CommandOutcomeUnknown, errorText, harnessFacts, harnessLabel, HostRefused, HostUnavailable, runtimeCapability, TurnRefused } from '@polyforge/contract';
import type { Answer, Connection, DeliveryMode, EventPacket, History, ImageAttachment, Lease, Message, ReplyStamp, Session, Transport } from '@polyforge/contract';
import { connectionLink } from '../kit/connection-status.ts';
import type { ConnectionLink } from '../kit/connection-status.ts';
import { randomUuid } from '@polyforge/contract';
import { usePullRefresh, usePullUpRefresh } from '../kit/pull-refresh.ts';
import { connectionLost, onLoginRenewed } from '../kit/host-login.ts';
import { checkAttachmentLimits, prepareAttachments } from './SessionAttachments.tsx';
import type { ComposerAttachment } from './SessionAttachments.tsx';
import { useFileLinks } from '../kit/FileLinks.tsx';
import { pastedFiles } from '../kit/image-attachments.ts';
import type { OpenDialog } from './SessionDialog.tsx';
import { MessageRow, StreamRate, StreamedReply } from './SessionMessage.tsx';
import type { Blocks, MessageActions } from './SessionMessage.tsx';
import { TicketInputRow, TicketWordsContext, useTicketMembers } from './TicketInput.tsx';
import { turnGiven } from './ticket-input.ts';
import type { TrackTurn, Turn } from './TurnRail.tsx';
import { TurnActivity } from './TurnActivity.tsx';
import { reuseHistory } from './history-reuse.ts';
import { HeardRows, historyBefore, joinEarlier, keepLoadedHistory, keepWake, recentHistory } from './session-history.ts';
import type { HeardRow } from './session-history.ts';
import { cachedHistory, keepHistory } from './history-cache.ts';
import { useSessionPermissions } from './SessionPermissions.tsx';
import { emptyToolRuns, reduceToolRuns } from './tool-runs.ts';
import type { MessageLook } from './SessionTools.tsx';
import type { ToolRun } from './tool-runs.ts';
import type { Steering } from './SessionRunningDetail.tsx';
import type { WorktreeActions } from './SubagentWorktree.tsx';
import { modelDisplay } from '../kit/model-label.ts';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import type { HarnessChoice } from '../kit/model-controls.tsx';
import { useSessionOptions } from '../kit/useSessionOptions.ts';
import { sentAttachments, uploadSessionFile } from '../kit/session-upload.ts';
import { sessionPlace } from '../kit/session-place.ts';
import { useComposerMenus } from './ComposerMenus.tsx';
import { addMention, mentionBlock } from './session-mentions.ts';
import type { SessionMention } from './session-mentions.ts';
import { builtinDraft, paletteCommands } from './slash-commands.ts';
import type { BuiltinCommand } from './slash-commands.ts';
import { continueMarkdownLists } from '../kit/markdown-list-continuation.ts';
import { usePhone } from '../kit/mobile-shell.ts';
import { quietTimes } from '../kit/session-time.ts';
import { sendQueue } from './send-queue.ts';
import type { QueuedMessage } from './send-queue.ts';
import { deliveryFor, draftOf, fromQueued, nextToSend, pendingStatus, restoreDraft, takeBack } from './pending-send.ts';
import type { PendingDraft, PendingSend } from './pending-send.ts';
import { call } from '../kit/transport.ts';
import { toast } from '../kit/ui/index.ts';
import { FeedbackContext } from '../kit/feedback/context.ts';
import { reportPrompt, reportSaysNone } from './session-report.ts';
const idle: Lease = { running: false, awaiting: false };
/** A session the view watches: one at work, or with background work (the running list above the composer shows it). */
const watched = (lease: Lease) => lease.running || lease.awaiting || Boolean(lease.background);
const empty: History = { messages: [], tools: [], entryIds: [], hasMore: false };
/** A lost session's next try, the last one again and again until it is back. */
const retryDelays = [300, 900, 1_800, 4_000, 8_000, 10_000];
/** A watch that lasted this long was back for good: the next loss starts from the first delay. */
const stableStreamMs = 15_000;
// The first read of a session shown from nothing holds fewer rows, so it shows sooner; the earlier ones follow as the
// thread scrolls up, and later reads hold the host's default.
const firstPage = 20;
const noCatalog: readonly never[] = [];
/** What a row takes in the thread, on the high side: a tool card's line and the gap after it. */
const foldedRowHeight = 48;
/** Away this long (a phone asleep, the app in the background), a watch that looks connected is watched again on return. */
const wakeAfterMs = 20_000;
export const messageKey = (message: Message, index: number) => message.entryId !== undefined ? `entry-${message.entryId}` : `index-${index}`;
export const emptyQueue = { steeringCount: 0, followUpCount: 0, steering: [] as string[], followUp: [] as string[] };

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

/**
 * A memory quoted into the next message; its text is appended only when the message is sent.
 * `truncated` marks a text cut to fit the prompt limit.
 */
export type MemoryReference = { id: string; title: string; text: string; truncated?: true };

export type ComposerState = {
  draft: string;
  attachments: ComposerAttachment[];
  references: MemoryReference[];
  /** The sessions chosen with 「@」, which the message tells this session's AI how to reach. */
  mentions?: SessionMention[];
  attaching?: boolean;
  /** The message sent and not yet shown by the host (pending-send.ts): it stands at the end of the conversation. */
  pending?: PendingSend;
  /** The user stopped the last turn; the runtime stays released until 恢复 or the next turn. */
  paused?: boolean;
  /** 「从此处编辑」: the history row id of the user message the next send replaces, with everything after it. */
  editing?: string;
  /** What each sub-agent's 插话 box holds, by its task: closing the detail loses none of it. */
  steering?: Readonly<Record<string, Steering>>;
};
export const emptyComposer: ComposerState = { draft: '', attachments: [], references: [] };

/**
 * The request IDs whose echo this page saw: a lost answer for one of them does not queue it again. Page-wide, as the send
 * queue is: a send outlives its view (a tab switch).
 */
const echoed = new Set<string>();
/** A feedback summary waiting on the session's turn: its request, whether the send began, and the latest reply. */
type SummaryAsked = { requestId: string; armed: boolean; started: boolean; answer: string; resolve: (value: string | undefined) => void };
/** The session's state changed between the read a send was based on and the send. */
class StateChanged extends Error {}

const messageLimit = 100_000; // The workstation's prompt limit in UTF-16 units.
const truncationNote = '\n[记忆正文已截断]';
const referenceBlock = ({ title, text }: Pick<MemoryReference, 'title' | 'text'>) => `［引用记忆］${title}\n${text}`;

/**
 * The prompt text for a draft: the draft, then one `@path` line per uploaded file, then how to reach the sessions
 * chosen with 「@」, then one `［引用记忆］<title>\n<text>` block per memory reference, separated by blank lines.
 */
export function composeMessage(draft: string, attachments: readonly ComposerAttachment[], references: readonly MemoryReference[],
  mentions: readonly SessionMention[] = []) {
  const files = attachments.flatMap(item => item.kind === 'file' ? [`@${item.path}`] : []);
  const extra = [files.join('\n'), mentionBlock(mentions), ...references.map(referenceBlock)].filter(Boolean);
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
  const used = composeMessage(composer.draft, composer.attachments, [], composer.mentions).length;
  const space = messageLimit - used - referenceBlock({ title, text: '' }).length - 2;
  if (space <= truncationNote.length) return composer;
  const reference: MemoryReference = text.length <= space ? { id: memory.id, title, text }
    : { id: memory.id, title, text: `${text.slice(0, space - truncationNote.length).replace(/[\uD800-\uDBFF]$/, '')}${truncationNote}`, truncated: true };
  return { ...composer, references: [reference] };
}

/** Where the session runs, shown as 「项目 · 工作机」 in the meta row. */
export type SessionLocation = { project?: string; workstation: string };

// Reading positions survive the remount that a tab switch causes.
type ReadingPosition = { follow: boolean; top: number; anchor?: { key: string; offset: number } };
export const readingPositions = new Map<string, ReadingPosition>();

/** A tool call that ended in this page's stream (SessionPanel's `onToolEnd`). */
export type ToolEnd = { toolCallId: string; toolName: string; isError: boolean; output?: string };

/**
 * The session component: its history stream, rows, tool rows, composer and controls.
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
  /**
   * A Step session's record view: opened by id even when the session list leaves it out, with no composer, model or
   * permission controls. Only the read-only transport actions (history, status, watch) address it.
   */
  record?: boolean;
  /** Rendered between the conversation history and the composer (in record mode too); absent leaves no DOM. */
  beforeComposer?: ReactNode;
  /**
   * What the composer sends is a formal answer, not a message to the session: words only, given to this instead. A
   * failure keeps the words in the composer with its reason, which goes once the failure's `until` settles, if it has one.
   */
  onAnswer?: (text: string) => Promise<void>;
  /** The message box's hint, in place of the session's own. */
  placeholder?: string;
  /** A step's or a ticket butler's session: the system, other AIs and the owner write to it, and each input says who. */
  ticketInputs?: boolean;
  /** Goes to where a step's round began, the run's `turn` that gave it, or without one to the latest; another object goes again. */
  goTo?: GoTo;
};
export type GoTo = { turn?: number };

export type PanelProps = Omit<SessionPanelProps, 'sessionId' | 'session' | 'composer' | 'updateComposer'> & {
  session: Session; composer: ComposerState; updateComposer: (update: (current: ComposerState) => ComposerState) => void;
};


export function useSessionPane({ transport, session, connection, onSettled, onActivity, onToolEnd, composer, updateComposer, onFork, fork, onForgetFork,
  sendKey = 'enter', showThinking = true, location, harnessChoice, onManageConnections, onNewSession, readOnly, record = false, landmark = 'region',
  label = '当前会话', showLocation = true, onAnswer, placeholder, ticketInputs = false, goTo }: PanelProps) {
  const { id } = session;
  const { key } = connection;
  const workflow = session.kind === 'workflow';
  const { harnessOf } = useContext(TicketWordsContext);
  const unavailable = record ? undefined : runtimeCapability(session.harness, connection.claude, connection.harnesses);
  // What this page showed of the session last time it was open: shown at once while the first read brings it up to date.
  const [cached] = useState(() => {
    const kept = cachedHistory(`${key}:${id}`);
    return kept && recentHistory(kept, readingPositions.get(`${key}:${id}`)?.anchor?.key.slice('entry-'.length));
  });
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
  // It has text, not thinking alone.
  const [speaking, setSpeaking] = useState(false);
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
  const toolRuns = useRef(tools);
  toolRuns.current = tools;
  const [status, setStatus] = useState<Lease>({ running: connection.list.running.includes(id), awaiting: connection.list.awaiting.includes(id) });
  const [leaseKnown, setLeaseKnown] = useState(false);
  const [loading, setLoading] = useState(true);
  const [paging, setPaging] = useState(false);
  const [ready, setReady] = useState(false);
  const { draft, attachments, references, mentions, attaching, editing, pending } = composer;
  // A message on its way: the conversation's history and the session's controls hold still until the host answers.
  const sending = pending?.phase === 'sending';
  // What the stream's handlers read of the composer (its effect does not restart for it): the message waiting for its
  // echo, and how many user messages the conversation shows that the history does not hold yet.
  const pendingNow = useRef(pending);
  const summaryAsked = useRef<SummaryAsked | null>(null);
  const retryWaiting = useRef(false);
  const retryAt = useRef(0);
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
    /** No message stands at the end of the conversation any more (its echo came, or 改后重发 took it back). */
    freed: () => void;
    /** The host took the sent message `requestId`. */
    took: (requestId: string, delivery?: DeliveryMode) => void;
    /** The session runs no turn and waits for no answer, as the last status read said. */
    idle: () => boolean;
    stop: () => Promise<'requested' | 'idle'>;
    resume: () => Promise<void>;
    refresh: () => Promise<boolean>;
    /** The page before the loaded rows, or all of them back to row `from`. Whether it joined them (or they held `from`). */
    older: (from?: string) => Promise<boolean>;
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
  // The turn whose earlier rows are being read: they are drawn, then the thread jumps to it.
  const [seeking, setSeeking] = useState<string>();
  const turnPrefix = useId();
  const rail = useRef<HTMLElement>(null);
  const trackTurn = useRef<TrackTurn>(null);
  const positionKey = `${key}:${id}`;
  const restoring = useRef(readingPositions.get(positionKey));
  const follow = useRef(restoring.current?.follow ?? true);
  const savePosition = useRef(0);
  // Where the reader left the thread: a taller box pulls scrollTop back before its observer runs.
  const scrolled = useRef(0);
  const beforePrepend = useRef<ReadingPosition & { height: number } | null>(null);
  // The host refused the last earlier page: only the reader asks for it again.
  const olderRefused = useRef(false);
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
    const before = beforePrepend.current;
    const saved = restoring.current;
    // The scrollTop that puts `place`'s message back where it stood, if it is drawn.
    const topFor = ({ anchor }: ReadingPosition) => {
      const target = anchor && [...el.querySelectorAll<HTMLElement>('[data-message-key]')].find(item => item.dataset.messageKey === anchor.key);
      return target && el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset;
    };
    if (before) {
      // By the message being read, as newer rows may be drawn under it at once; with none, by how much taller the thread is.
      const pulled = scrolled.current - before.top;
      el.scrollTop = follow.current ? el.scrollHeight : topFor(before) ?? before.top + el.scrollHeight - before.height;
      scrolled.current = el.scrollTop + pulled;
      beforePrepend.current = null;
    } else if (saved && (!loading || cached)) {
      // Return to the message that was at the top when this tab was last shown.
      restoring.current = undefined;
      el.scrollTop = saved.follow ? el.scrollHeight : topFor(saved) ?? saved.top;
      trackTurn.current?.();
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
    // The frame's edge, not the thread's own: a keyboard's slide (mobile-shell.ts) moves the thread inside its frame.
    const frame = el.closest('.session-transcript-frame')!;
    let edge = frame.getBoundingClientRect().top;
    const observer = new ResizeObserver(entries => {
      const grew = streamGrew.current;
      streamGrew.current = false;
      if (!el.clientHeight) return;
      const moved = frame.getBoundingClientRect().top - edge;
      edge += moved;
      if (beforePrepend.current || restoring.current) return;
      if (!follow.current) {
        // What stands above the thread grew or shrank: the message being read keeps its place on the screen.
        if (moved) el.scrollTop = scrolled.current + moved;
        return;
      }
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

  /** Resolves the summary wait once: its words, '' when none was found, undefined when it did not come. */
  const settleSummary = (value: string | undefined, only?: SummaryAsked) => {
    const current = summaryAsked.current;
    if (!current || (only && current !== only)) return;
    summaryAsked.current = null;
    current.resolve(value);
  };

  useEffect(() => {
    let closed = false;
    let current = idle;
    let serial = 0;
    let historyRead = 0;
    let historyView = cached ?? empty;
    // A remembered history may hold earlier pages, which a read of the latest rows keeps.
    let paged = Boolean(cached);
    let historyShown = Boolean(cached);
    const heardRows = new HeardRows();
    let pagePending: Promise<void> | undefined;
    let lastSync = 0;
    let recordEnded = false;
    let streamFailed = false;
    let suspended = false;
    let connectedAt = 0;
    let retryAttempt = 0;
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
    // The last status read's refusal, shown as the session's notice until one succeeds.
    let refusal = '';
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
    const setBlocks = (next: Blocks | ((blocks: Blocks) => Blocks), stamp?: ReplyStamp, thoughts?: Blocks) => {
      setStreaming(reply.update(next, stamp, thoughts));
      setSpeaking(reply.text !== '');
    };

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
      // The turns name every user message of the session: one the reply since has pushed off the page read is heard too.
      const users = echo ? [echo] : [...value?.messages ?? [], ...value?.turns ?? []];
      const summary = summaryAsked.current;
      if (summary && users.some(message => message.requestId === summary.requestId)) summary.started = true;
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
      if (named.has(requestId)) {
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
      const heardRead = heardRows.read();
      try {
        const value = await call(transport, 'history', historyShown ? address : { ...address, tail: firstPage });
        if (closed || historyRead !== revision) return false;
        opening = false;
        historyStale = false;
        historyShown = true;
        setReadFailure(undefined);
        const runs = new Map([...toolRuns.current.previous, ...toolRuns.current.current.values()].map(run => [run.key, run]));
        const woken = keepWake(historyView, heardRows.following.flatMap((row): HeardRow[] => {
          if (typeof row !== 'string') return [{ message: row }];
          const run = runs.get(row);
          return run ? [{ tool: { ...run, status: run.status === 'running' ? 'unknown' as const : run.status } }] : [];
        }), value, paged);
        const loaded = woken === value && paged ? keepLoadedHistory(historyView, value) : woken;
        if (loaded === value) paged = false;
        heardRead(loaded);
        // The rows it shows already keep their objects, so they do not render again (history-reuse.ts).
        historyView = reuseHistory(historyView, loaded);
        setHistory(historyView);
        if (staleStream && (!current.running || (replayRead !== undefined && revision > replayRead))) {
          staleStream = false;
          replayRead = undefined;
          setBlocks({});
        }
        // The live calls of earlier turns the read does not hold go, as a refreshed page would not show them.
        dispatchTools({ type: 'history', keys: new Set(historyView.tools.map(tool => tool.key)), before: seen });
        // After a gap the durable snapshot can contain messages that never appeared in SSE.
        setLive(messages => remainingMessages(historyView, messages, arrivals.current, seen));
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
      // keeps none of what was missed.
      if (watcher && watcher.token === connectedToken) resumeToken = watcher.token;
      connectedToken = undefined;
      replayRead = undefined;
      if (watcher) {
        watcher.reject(new Error(text));
        void call(transport, 'unwatch', { key, watch: watcher.token }).catch(() => undefined);
        watcher = undefined;
      }
      if (connectedAt && Date.now() - connectedAt >= stableStreamMs) retryAttempt = 0;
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

    /** The host answered and would not (the session was deleted elsewhere, say): this session's own notice, and no outage. */
    function refused(text: string) {
      streamFailed = false;
      retryAttempt = 0;
      setStreamError('');
      setError(refusal = text);
      // What waited to go did not: it says so, with 重试, rather than wait for a connection that is there.
      const next = nextToSend(outbox.list(id));
      if (next) outbox.update(id, next.requestId, next.went ? { state: 'unknown' } : { state: 'failed', error: text });
    }

    /** The status read is due: 2.5 s after the last one while the session runs or a queued message waits to go (a record view also checks an idle Step until a run ends), 30 s otherwise and while the host refuses it. */
    function syncDue() {
      if (refusal) return Date.now() - lastSync >= 30_000;
      const retryDue = retryWaiting.current && Date.now() >= retryAt.current;
      return Date.now() - lastSync >= (current.running || (record && !recordEnded) ? 2_500
        : retryWaiting.current ? (retryDue ? 0 : 2_500) : nextToSend(outbox.list(id)) ? 2_500 : 30_000);
    }

    /** Ends the watch without reporting a stream failure (a Step's record view falls back to history). */
    function detachWatch() {
      const old = watcher;
      if (!old) return;
      watcher = undefined;
      connectedToken = undefined;
      old.promise.catch(() => undefined);
      old.resolve(false);
      void call(transport, 'unwatch', { key, watch: old.token }).catch(() => undefined);
      setReady(false);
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
      retryAttempt = 0;
      void recover();
    }

    function scheduleRecovery() {
      if (closed || retryInFlight || retryTimer !== undefined) return;
      if (!streamFailed || document.visibilityState !== 'visible') {
        setRetrying(false);
        return;
      }
      setRetrying(true);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (document.visibilityState === 'visible') void recover();
        else setRetrying(false);
      }, retryDelays[Math.min(retryAttempt++, retryDelays.length - 1)]);
    }

    async function recover() {
      if (closed || retryInFlight) return;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      retryInFlight = true;
      setRetrying(true);
      try {
        // First the watch catches up from where it stood; only a host that keeps none of what was missed (a gap too
        // long, a restarted service) makes the view read the history again.
        let fresh = false;
        if (resumeToken) {
          try { fresh = !await watch(resumeToken, true); } catch { return false; }
          if (closed) return false;
          if (!fresh) {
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
        if (!lease || !loaded) return false;
        setError('');
        // With something to follow, or to send, the session is back once its watch connects (`connected` says so), not before.
        if (watched(lease) || nextToSend(outbox.list(id))) await watch();
        else {
          streamFailed = false;
          retryAttempt = 0;
          setStreamError('');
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
        if (refusal) {
          const said = refusal;
          refusal = '';
          setError(now => now === said ? '' : now);
          void readHistory();
        }
        const finished = current.running && !value.running;
        report(value);
        if (value.contextUsage) setUsage(value.contextUsage);
        // The host took the message and runs no turn: the turn ended unseen, or a resend got the first one's answer.
        if (!value.running && !value.awaiting && pendingNow.current?.phase === 'sent' && settledFor === undefined && settledBeforeEcho()) {
          settledAborted = false;
          settledSeen = false;
          void readHistory();
        }
        if (record && (finished || watcher && !watched(value))) { recordEnded = true; detachWatch(); }
        if (finished && !recovering) {
          modelHeard();
          staleStream = true;
          void readHistory();
        }
        if (watched(value) && attach && !opening && !watcher && !streamFailed && !suspended) void watch().catch(() => undefined);
        if (!recovering && (!retryWaiting.current || Date.now() >= retryAt.current)) void flush();
        return value;
      } catch (failure) {
        if (closed || serial !== revision) return;
        if (failure instanceof HostRefused) refused(errorText(failure));
        else if (attach && !streamFailed) failed(errorText(failure));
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
          const summary = summaryAsked.current;
          if (summary?.armed && !event.resumed) settleSummary(undefined, summary);
          connectedAt = Date.now();
          connectedToken = event.resumable ? token : undefined;
          // It asked to catch up and the host keeps none of what it missed: what the view showed running may have ended.
          const gap = resumeToken !== undefined && !event.resumed;
          resumeToken = undefined;
          if (!event.resumed) heardRows.lose();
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
          // A retry starts so too: the line keeps saying it until the model writes.
          activity.restart();
          dispatchTools({ type: 'turn-start' });
          ++serial;
          report({ running: true, awaiting: false });
          void sync(false);
          // A turn that background work woke starts with its notice row (store.ts), which no live event carries.
          void readHistory();
          break;
        case 'retry': activity.retrying(event); break;
        case 'retry-end': activity.retrying(undefined); break;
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
            if (event.message.entryId !== undefined) heardRows.add({ ...event.message, entryId: event.message.entryId });
            setLive(messages => [...messages, event.message]);
          }
          if (event.message.role === 'user') heard(undefined, event.message);
          const summaryNow = summaryAsked.current;
          if (summaryNow?.started && event.message.role === 'assistant' && event.message.text.trim()) summaryNow.answer = event.message.text;
          break;
        case 'tool': {
          // A background sub-agent's progress is no word of the turn's own model.
          if (event.phase !== 'agent') modelHeard();
          const seq = ++arrival.current;
          if (event.phase === 'start') {
            activity.endCall(event.toolCallId);
            if (event.toolKey !== undefined) heardRows.add(event.toolKey);
          }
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
          const summaryDone = summaryAsked.current;
          if (summaryDone) settleSummary(event.aborted || lastNotice.trim() !== '' || !summaryDone.answer.trim() ? undefined
            : reportSaysNone(summaryDone.answer) ? '' : summaryDone.answer, summaryDone);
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
          if (!event.recorded) setError(event.text);
          if (current.running) setTurnFailed(true);
          break;
        case 'lost':
          if (record && event.notRunning) {
            // The Step's host is not live yet: keep the history shown and watch again when the lease says it runs.
            detachWatch();
            streamFailed = false;
            setStreamError('');
            void readHistory();
            break;
          }
          activity.clear();
          // No catching up with a watch the host refuses: the next try, a soon one, reads the status, which says whether the
          // session is gone (refused()). A stream the host closed refuses its watches too.
          if (event.refused && resumeToken) {
            resumeToken = undefined;
            retryAttempt = 0;
          }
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
      // Its request could not go either; it runs again once the connection is back (subscribeConnection below).
      if (connectionSnapshot().sources.includes('request')) return;
      if (retryWaiting.current && Date.now() < retryAt.current) return;
      retryWaiting.current = false;
      const entry = nextToSend(outbox.list(id));
      if (!entry) return;
      const requestId = entry.requestId;
      if (echoed.has(requestId)) {
        outbox.remove(id, requestId);
        return void flush();
      }
      const mode = deliveryFor(entry, { running: current.running, awaiting: current.awaiting });
      // A prompt takes the end of the conversation: the message still there leaves it first.
      const end = pendingNow.current;
      if (mode === 'wait' || (end && (mode === 'prompt' || end.phase !== 'sent'))) return;
      const delivery = mode === 'prompt' ? undefined : mode;
      flushing = true;
      outbox.update(id, requestId, { state: 'sending', went: mode });
      if (!delivery) composerUpdate.current(now => now.pending ? now : { ...now, pending: fromQueued(entry, outbox.draft(requestId)) });
      // Back in the queue: the message at the end of the conversation leaves it.
      const requeue = (change: Partial<QueuedMessage>) => {
        outbox.update(id, requestId, { state: 'held', went: entry.went, ...change });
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
        else if (failure instanceof TurnRefused) {
          requeue({ afterTurn: true, went: undefined });
          if (failure.waitAvailability) {
            retryWaiting.current = true;
            retryAt.current = Date.now() + 1_000;
            next = false;
          }
        }
        // The session moved on since it was read: it goes as the session takes it now.
        else if (failure instanceof StateChanged) requeue({ went: undefined });
        else {
          next = false;
          const unknown = failure instanceof CommandOutcomeUnknown;
          if (delivery) outbox.update(id, requestId, { went: entry.went, ...unknown ? { state: 'unknown' } : { state: 'failed', error: errorText(failure) } });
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
      activity.retrying(undefined);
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
        heardRows.lose();
        setHistory(historyView);
        setLive([]);
      }
      const summary = summaryAsked.current;
      if (summary && request?.id === summary.requestId) summary.armed = true;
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
    const unsubscribeLogin = onLoginRenewed(() => { if (refusal) void sync(); });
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
      freed() {
        if (watcher) void flush();
        // The session's other view may have sent it: its turn runs, and this one reads that now, not at its next poll.
        else if (!opening) void sync();
      },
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
        retryAttempt = 0;
        if (streamFailed) return (await recover()) === true;
        // The watch may look connected and be dead: a refresh watches again too.
        const watched = await rewatch();
        const loaded = await readHistory();
        return Boolean(await sync()) && loaded && watched;
      },
      idle: () => !current.running && !current.awaiting,
      async older(from) {
        // Back to a turn: after the page on its way, which may hold it.
        while (from && pagePending) await pagePending;
        if (from && historyView.entryIds.includes(from)) return true;
        const before = historyView.before;
        if (closed || pagePending || !historyView.hasMore || !before) return false;
        const { promise, resolve } = Promise.withResolvers<void>();
        pagePending = promise;
        setPaging(true);
        setError('');
        try {
          const page = await call(transport, 'history', { ...address, before, ...(from && { from }) });
          if (closed) return false;
          // The latest rows may have been read again meanwhile, and start earlier or later than when this page was asked for.
          const joined = joinEarlier(page, historyView, before);
          if (!joined) return false;
          const el = thread.current;
          if (el) beforePrepend.current = { ...readPosition(el, false), height: el.scrollHeight };
          paged = true;
          olderRefused.current = false;
          historyView = joined;
          setHistory(historyView);
          return true;
        } catch (failure) {
          olderRefused.current = !connectionLost(failure);
          showError(failure);
          return false;
        } finally {
          pagePending = undefined;
          resolve();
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
      unsubscribeLogin();
      unsubscribe();
      settleSummary(undefined);
      api.current = null;
      if (watcher) {
        watcher.reject(new Error('会话已切换。'));
        void call(transport, 'unwatch', { key, watch: watcher.token }).catch(() => undefined);
      }
    };
  }, [transport, key, id, unavailable, session.harness, reply, record]);

  useEffect(() => {
    const summary = summaryAsked.current;
    if (!summary) return;
    if (pending && pending.requestId === summary.requestId) {
      if (pending.phase === 'failed' || pending.phase === 'unknown') settleSummary(undefined, summary);
    } else if (!summary.started) settleSummary(undefined, summary);
  }, [pending]);

  const sessionOptions = useSessionOptions(transport, key, id, `${session.harness}\n${session.cwd}`,
    !record && !unavailable && !session.archived, leaseKnown, status.running);
  // With no model to start the runtime with, a send could only fail; the hint under the composer says why.
  const { noModels } = sessionOptions;
  // Model names come from the catalog only once a menu has read it; until then a reply shows its model ID.
  const catalogModels = sessionOptions.value?.catalog?.models ?? noCatalog;
  // A reply still streaming has no model of its own yet: the runtime's is the one writing it.
  const runtimeModel = sessionOptions.value?.runtime.model;
  const permissions = useSessionPermissions(id, !record && !unavailable && !session.archived && !workflow, status.running);
  // The session's send queue (send-queue.ts): what waits to reach the host or to be taken in, kept across a reload.
  const outbox = sendQueue();
  const queuedMessages = useSyncExternalStore(outbox.subscribe, () => outbox.list(id));
  useEffect(() => { if (!pending) api.current?.freed(); }, [pending]);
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
  // An answer on its way holds back every other send: its ticket may go on before the receipt comes.
  const [answering, setAnswering] = useState(false);
  const canCompose = !answering && !record && !unavailable && !session.archived && !loading && !status.awaiting && !attaching && !stopping &&
    !stopPending && !resuming && !sessionOptions.saving;
  const canSubmit = canCompose && !retrying && !streamError;
  // A message can always be sent: what cannot go at once waits in the queue, in order.
  const free = !pending && !queuedMessages.length;
  const canSend = canCompose && !status.running;
  const canOperate = canSubmit && !status.running && leaseKnown && !dialogs.length && free;
  const forkAllowed = session.harness !== 'unknown' && harnessFacts[session.harness].features.fork;
  const canFork = canOperate && forkAllowed && !workflow;
  const canDeliver = canCompose && status.running;
  const hasDraft = Boolean(draft.trim() || attachments.length || references.length || mentions?.length);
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
  async function submitAnswer(give: NonNullable<typeof onAnswer>) {
    if (answering || !draft.trim()) return;
    if (attaching || attachments.length || references.length || mentions?.length) {
      setError(mentions?.length ? '正式答复只收文字：请先移除附件、记忆引用和要联系的会话。' : '正式答复只收文字：请先移除附件和记忆引用。');
      return;
    }
    setAnswering(true);
    setError('');
    try {
      await give(draft.trim());
      updateComposer(current => ({ ...current, draft: current.draft === draft ? '' : current.draft, editing: undefined }));
    } catch (failure) {
      const reason = errorText(failure);
      setError(reason);
      const settled = () => setError(current => current === reason ? '' : current);
      void (failure as { until?: Promise<unknown> }).until?.then(settled, settled);
    } finally { setAnswering(false); }
  }
  /** `command`: a message the palette sends in place of the draft (/compact typed out and chosen with Enter). */
  async function submit(delivery?: DeliveryMode, command?: string) {
    if (onAnswer && command === undefined) return submitAnswer(onAnswer);
    const body = command ?? draft;
    const attached = attachments.length > 0 || references.length > 0 || Boolean(mentions?.length);
    const own = builtinDraft(body, ownCommands);
    if (own && own.name !== 'compact' && !attached) { runCommand(own.name); return; }
    if (own?.name === 'compact') {
      if (delivery || status.running) {
        setError('当前回复结束后才能压缩上下文。');
        return;
      }
      // An attachment would become the compaction's instructions, or turn it into a prompt (a picture): it stays here.
      if (attached) {
        setError(`压缩上下文不能带${mentions?.length ? '附件、记忆引用或要联系的会话' : '附件或记忆引用'}：请先移除它们，或改成普通消息发送。`);
        return;
      }
      // A session whose runtime refuses /compact (a butler session) would stop on it.
      const refused = await menus.compactRefusal();
      if (refused) {
        setError(`此会话不能压缩上下文：${refused}`);
        return;
      }
    }
    if (!(delivery ? canDeliver : canSend && !noModels && !switching) || (command === undefined && !hasDraft) || !api.current || sessionOptions.savingRef.current) return;
    const sent = { draft, attachments, references, mentions, editing: delivery ? undefined : editing };
    const text = composeMessage(body, attachments, references, mentions);
    if (text.length > messageLimit) {
      setError('消息超过 100,000 字符，请缩短草稿或移除记忆引用。');
      return;
    }
    const images: ImageAttachment[] = attachments.flatMap(item => item.kind === 'image' ? [item.image] : []);
    const requestId = randomUuid();
    const restore: PendingDraft = { draft: sent.draft, attachments: sent.attachments, references: sent.references,
      ...(sent.mentions && { mentions: sent.mentions }), ...(sent.editing !== undefined && { editing: sent.editing }) };
    // Straight out, at the end of the conversation (no queue shown): a message to the idle session, nothing before it.
    const direct = !delivery && free && !offline && canSubmit;
    // The message leaves the composer at once.
    updateComposer(current => ({
      ...current,
      draft: current.draft === sent.draft ? '' : current.draft,
      attachments: current.attachments === sent.attachments ? [] : current.attachments,
      references: current.references === sent.references ? [] : current.references,
      mentions: current.mentions === sent.mentions ? undefined : current.mentions,
      editing: current.editing === sent.editing ? undefined : current.editing,
      ...(direct && { pending: { requestId, text, images, phase: 'sending' as const, restore,
        ...(sent.editing !== undefined && { editOf: sent.editing }) } }),
    }));
    follow.current = true;
    setSeeking(undefined);
    setError('');
    setPaused(false);
    if (direct) return go({ requestId, text, images, phase: 'sending', restore, ...(sent.editing !== undefined && { editOf: sent.editing }) });
    outbox.add({ session: id, requestId, text, images, kind: delivery ?? 'prompt', state: 'held',
      ...(sent.editing !== undefined && { editOf: sent.editing }) }, false, restore);
    void api.current.flush();
  }

  /** Why the main session cannot take a 转话 now, else nothing. */
  function relayRefusal(): string | undefined {
    return !api.current || !(status.running ? canDeliver : canSend && !noModels && !switching) ? '主会话现在不能发送消息。' : undefined;
  }

  /** Sends text outside the composer's draft: straight out when idle and free, else into the queue. */
  function sendOutsideDraft(requestId: string, text: string, delivery?: DeliveryMode) {
    const restore: PendingDraft = { draft: text, attachments: [], references: [] };
    follow.current = true;
    setSeeking(undefined);
    setError('');
    if (!delivery && free && !offline && canSubmit) {
      const message: PendingSend = { requestId, text, images: [], phase: 'sending', restore };
      updateComposer(current => ({ ...current, pending: message }));
      void go(message);
      return;
    }
    outbox.add({ session: id, requestId, text, images: [], kind: delivery ?? 'prompt', state: 'held' }, false, restore);
    void api.current?.flush();
  }

  /**
   * 转话 from a Claude sub-agent's panel (pi-web relayToClaudeSubagent): `text` goes as the main session's own message — a
   * steer into the turn running, else its next prompt — the composer's draft left as it is. Answers why it did not go.
   */
  function relay(text: string): string | undefined {
    const delivery: DeliveryMode | undefined = status.running ? 'steer' : undefined;
    const notReady = relayRefusal();
    if (notReady || !api.current) return notReady;
    sendOutsideDraft(randomUuid(), text, delivery);
  }

  /** Sends `message`, the prompt at the end of the conversation; offline, or refused into a turn, it joins the queue. */
  async function go(message: PendingSend) {
    if (!api.current) return;
    const { requestId, text, images, editOf } = message;
    const mark = (change: Partial<PendingSend>) =>
      updateComposer(current => current.pending?.requestId === requestId ? { ...current, pending: { ...current.pending, ...change } } : current);
    const requeue = (change: Partial<QueuedMessage>) => {
      outbox.add({ session: id, requestId, text, images, kind: 'prompt', state: 'held', ...(editOf !== undefined && { editOf }), ...change }, true,
        message.restore);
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
      else if (failure instanceof TurnRefused) {
        requeue({ afterTurn: true });
        if (failure.waitAvailability) {
          retryWaiting.current = true;
          retryAt.current = Date.now() + 1_000;
        }
      }
      else if (failure instanceof StateChanged) requeue({});
      // Whether it ran is read back from the history (刷新核对).
      else if (failure instanceof CommandOutcomeUnknown) mark({ phase: 'unknown' });
      // The view went before the message did (a tab switch): the session's sender takes it from the queue.
      else if (!api.current) requeue({});
      else mark({ phase: 'failed', error: errorText(failure) });
      if (!(failure instanceof TurnRefused && failure.waitAvailability)) void api.current?.flush();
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
      outbox.add({ session: id, requestId, text: pending.text, images: pending.images, kind: status.running ? 'steer' : 'prompt', state: 'held',
        ...(!status.running && pending.editOf !== undefined && { editOf: pending.editOf }) }, false, pending.restore);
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
    const draft = outbox.draft(entry.requestId) ?? draftOf(entry);
    outbox.remove(id, entry.requestId);
    if (recall) {
      updateComposer(current => restoreDraft(current, draft, entry.state === 'unknown' || Boolean(entry.went)));
      input.current?.focus({ preventScroll: true });
    }
    void api.current?.flush();
  }

  /** 「重试」 a refused queued message: a new request in its place. */
  function retryQueued(entry: QueuedMessage) {
    if (entry.state !== 'failed') return;
    outbox.update(id, entry.requestId, { requestId: randomUuid(), state: 'held', error: undefined, went: undefined });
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
    if (onAnswer) {
      setError('正式答复只收文字，附件没有加入。');
      return;
    }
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
  // A lost live connection (streamError, set until one of the pane's own retries brings it back) is the page's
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
    if (!olderSentinel || !root || offline) return;
    let near = false;
    const read = () => {
      // An earlier page that arrived but is not drawn yet: these are the old rows' places. This runs again once it is.
      if (!near || beforePrepend.current) return;
      // Rows folded under a wake's line keep the top as far as if they showed: a page that folds into one line does not
      // read on by itself. A reader who scrolls up from the bottom reads on as ever.
      const away = root.scrollHeight - root.scrollTop - root.clientHeight >= 80;
      const folded = [...root.querySelectorAll<HTMLElement>('.session-process[data-wake]')].reduce((rows, line) => rows + Number(line.dataset.wake), 0);
      const distance = root.getBoundingClientRect().top - olderSentinel.getBoundingClientRect().bottom + folded * foldedRowHeight;
      if (away || distance < root.clientHeight * 1.5) void api.current?.older();
    };
    const observer = new IntersectionObserver(entries => {
      near = entries.at(-1)!.isIntersecting;
      if (!olderRefused.current) read();
    }, { root, rootMargin: '150% 0px 0px 0px' });
    observer.observe(olderSentinel);
    root.addEventListener('scroll', read);
    return () => {
      observer.disconnect();
      root.removeEventListener('scroll', read);
    };
    // `paging` renews the observer when a page read ends, so a sentinel still in reach asks for the next one.
  }, [olderSentinel, history, paging, offline]);

  async function answer(request: OpenDialog, value: Answer) {
    if (!api.current) throw new Error('会话已切换。');
    await api.current.answer(request, value);
  }

  const streamed = streaming;
  // New rows or a new reply while the thread is read further up mark 「回到最新消息」.
  const last = live.at(-1)?.entryId ?? history.entryIds.at(-1);
  const shown = useRef({ last, streamed });
  useEffect(() => {
    if (!follow.current && (last !== shown.current.last || streamed && !shown.current.streamed)) setUnseen(true);
    shown.current = { last, streamed };
  }, [last, streamed]);
  function measureDistance(el: HTMLElement) {
    // The phone's note takes its line from the slide; the reader's distance from the bottom is to the slide's foot.
    const room = el.parentElement?.clientHeight || el.clientHeight;
    const far = el.scrollHeight - el.scrollTop - room > room / 4;
    setDistant(far);
    if (!far) setUnseen(false);
  }
  function jumpToLatest() {
    const el = thread.current;
    if (!el) return;
    follow.current = true;
    setSeeking(undefined);
    setUnseen(false);
    el.scrollTo({ top: el.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }
  const messages = useMemo(() => [...history.messages, ...live], [history.messages, live]);
  // A phone writes a message's time only ten minutes or more after the one before.
  const quiet = useMemo(() => phone ? quietTimes(messages) : undefined, [phone, messages]);
  const pendingText = pending?.text;
  const pendingMessage = useMemo<Message>(() => ({ role: 'user', text: pendingText ?? '' }), [pendingText]);
  // A step's record knows its Harness from the run only.
  const known = session.harness === 'unknown' ? harnessOf?.(id) ?? 'unknown' : session.harness;
  const harness = known === 'pi' ? 'pi' : harnessLabel(known);
  const state = status.awaiting ? '等待权限或输入' : status.running ? '运行中' : paused ? '已暂停' : '空闲';
  const needsConfirmation = status.awaiting && dialogs.some(({ dialog }) => dialog.method === 'confirm');
  // The turn runs and waits for no answer: the at-work line stays at the bottom of the messages.
  const working = status.running && !status.awaiting;
  const forkPhase = fork?.phase;
  const showStop = status.running || stopping;
  const stopDisabled = stopping || stopPending;
  const stopButton = <button type="button" className="session-command session-stop" aria-label={stopping ? '停止中…' : '停止'}
    title={needsConfirmation ? '停止' : '停止（Esc）'} disabled={stopDisabled} onClick={() => void stop()}><SessionIcon name="stop" /></button>;
  const members = useTicketMembers(messages, ticketInputs);
  // Every turn of the session as the host lists them, a loaded one by its message; those it has not listed yet follow.
  const turns = useMemo<Turn[]>(() => [...new Map<string, Turn>([
    ...(history.turns ?? []).map(({ entryId, text }): [string, Turn] => [`entry-${entryId}`, { key: `entry-${entryId}`, entryId, text }]),
    ...messages.flatMap((message, index): [string, Turn][] => {
      const key = messageKey(message, index);
      return message.role === 'user' ? [[key, { key, entryId: message.entryId, text: message.text, message }]] : [];
    }),
  ]).values()], [history.turns, messages]);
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
  // Why 「总结」 cannot send the fixed question now, in the order the confirm popover names them.
  const summaryRefusal = status.running || status.awaiting ? '会话正在运行'
    : unavailable || session.archived || readOnly ? '此会话不能发消息'
    : offline ? '连接已断开'
    : !(canSend && !noModels && !switching && free && !onAnswer) ? '现在不能发消息'
    : undefined;
  /** Sends the fixed question into the session and resolves with its summary, or '' / undefined when none came. */
  function summarize(): Promise<string | undefined> {
    if (summaryRefusal || !api.current) return Promise.resolve(undefined);
    settleSummary(undefined);
    const requestId = randomUuid();
    const { promise, resolve } = Promise.withResolvers<string | undefined>();
    summaryAsked.current = { requestId, armed: false, started: false, answer: '', resolve };
    sendOutsideDraft(requestId, reportPrompt);
    return promise;
  }
  const actions = <div className="session-send-group">
    <div className="session-actions">
      {/* Only while a turn runs, as pi-web's ChatInput: a steer goes into the turn, a follow-up after it. */}
      {!session.archived && status.running && !status.awaiting && !onAnswer && <>
        <button type="button" className="session-turn session-steer" title={keyed('在当前回复及其工具调用完成后送达', sendShortcut)}
          aria-keyshortcuts={sendKeys} disabled={!canDeliver || !hasDraft} onClick={() => void submit('steer')}>引导</button>
        <button type="button" className="session-turn session-followup" aria-keyshortcuts={followUpKeys}
          title={keyed('这一轮结束后发送', followUpKeys)}
          disabled={!canDeliver || !hasDraft} onClick={() => void submit('followUp')}>排队</button>
      </>}
      {onAnswer && showStop && stopButton}
      {needsConfirmation && !session.archived && !onAnswer
        ? <button type="button" className="primary session-command session-send" aria-label="发送" disabled><SessionIcon name="send" /></button>
        : showStop && !onAnswer ? stopButton
        : !session.archived && <button type="submit" className="primary session-command session-send" aria-label="发送"
          title={keyed(onAnswer ? '发送正式答复' : '发送', sendShortcut)} aria-keyshortcuts={sendKeys}
          disabled={onAnswer ? answering || !draft.trim() : !canSend || !hasDraft || noModels || switching}><SessionIcon name="send" /></button>}
      {!session.archived && !showStop && !needsConfirmation && (paused || resumeFailed) && <button type="button"
        className="session-plain session-resume" title="重新连接运行时并回到空闲"
        disabled={loading || retrying || resuming || sending || status.awaiting || sessionOptions.saving}
        onClick={() => void resume()}><SessionIcon name="refresh" />{resuming ? '恢复中…' : '恢复'}</button>}
    </div>
  </div>;

  const actionsLocked = !canOperate || forkPhase === 'submitting';
  // One value for every user row's 「从此处编辑」 and 「新会话」 (SessionMessage.tsx MessageLocks).
  // The host refuses an edit while background work runs (its stop would end that work): the button says so beforehand.
  const backgroundWork = tasks.some(task => task.kind !== 'cron');
  const answers = Boolean(onAnswer);
  const messageLocks = useMemo(() => ({ edit: actionsLocked || Boolean(pending) || backgroundWork || answers,
    fork: !canFork || forkPhase === 'submitting' || Boolean(fork),
    ...(backgroundWork ? { editWhy: '后台任务还在运行，从此处编辑会结束它们；等它们结束后再编辑。' }
      : answers && { editWhy: '这张票在等你答复，先答复再编辑。' }) }),
  [answers, canFork, forkPhase, actionsLocked, pending, fork, backgroundWork]);
  const composerOpen = !record && !unavailable && (!session.archived || status.running);
  const composerForm = useRef<HTMLFormElement>(null);
  const menus = useComposerMenus({ transport, connectionKey: key, sessionId: id, draft, input, enabled: composerOpen && !session.archived,
    canCreate: Boolean(onNewSession), phone, run: runCommand,
    // A workflow's session has no mailbox, and an answer takes words only.
    ...(!workflow && !onAnswer && { mention: (session: SessionMention) =>
      updateComposer(current => ({ ...current, mentions: addMention(current.mentions, session) })) }) });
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
  }} placeholder={placeholder ?? (onAnswer ? '输入答复…' : status.running && !status.awaiting
    // Short enough for one line beside 引导, 排队 and 停止 on a 360 px phone (owner 2026-12-03).
    ? session.harness === 'pi' ? '引导或排队消息…' : '输入以引导…'
    // pi-web's words (owner 2026-12-05): both menus are there whenever the box is idle. A phone's box (360–412 px) shows
    // them whole only in their short form.
    : phone ? '消息… / 命令，@ 会话或文件' : '消息…输入 / 使用命令，输入 @ 查找会话或文件')} maxLength={messageLimit} />;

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

  // Kept while nothing the rows show changes: a key typed in the composer then renders none of the transcript.
  const editable = forkAllowed && !record && !unavailable && !session.archived;
  const forkable = editable && !workflow && Boolean(onFork);
  const renderMessage = useCallback((message: Message, index: number, { switched, final }: MessageLook) => {
    const key = messageKey(message, index);
    const entryId = message.entryId;
    const user = message.role === 'user' && entryId !== undefined;
    const switchedTo = switched && message.model ? modelDisplay(catalogModels, { id: message.model, provider: message.provider }) : undefined;
    const row = { value: message, messageKey: key, sessionId: id, selected: turnTarget === key, onError: setError, actions: messageActions,
      edit: user && editable ? editing === entryId ? 'editing' as const : 'ready' as const : undefined,
      fork: user && forkable ? fork?.phase === 'submitting' && fork.entryId === entryId ? 'busy' as const : 'ready' as const : undefined };
    const targetId = `${turnPrefix}-${key}`;
    if (ticketInputs && message.role === 'user') return <TicketInputRow key={key} {...row} targetId={targetId} members={members} />;
    return <MessageRow key={key} {...row} switchedName={switchedTo?.name} switchedTitle={switchedTo?.title}
      targetId={message.role === 'user' ? targetId : undefined} final={final} quietTime={quiet?.has(message)} />;
  }, [catalogModels, editable, editing, fork, forkable, id, members, messageActions, quiet, ticketInputs, turnPrefix, turnTarget]);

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
  const renderHead = useCallback((model?: ModelRef, streaming = false) => {
    const shown = model && modelDisplay(catalogModels, model);
    return <div className="session-turn-head">
      <h2>{harness}{shown && <span className="session-model-name" title={shown.title}>/{shown.name}</span>}</h2>
      {streaming && <StreamRate reply={reply} activity={activity} />}
    </div>;
  }, [activity, catalogModels, harness, reply]);
  const locateCard = useCallback((key: string) => setReveal({ key }), []);

  /** A loaded turn's message goes to the thread's top; a turn not loaded is read back to first. */
  async function goToTurn({ key, entryId, message }: Turn) {
    if (message) return jumpToTurn(key);
    if (seeking === key) return;
    setSeeking(key);
    if (!await api.current?.older(entryId)) setSeeking(current => current === key ? undefined : current);
  }
  function jumpToTurn(key: string) {
    const el = thread.current;
    const target = document.getElementById(`${turnPrefix}-${key}`);
    if (!el || !target) return;
    setSeeking(undefined);
    setTurnTarget(key);
    // A read of seconds may end while the reader types.
    if (!seeking || document.activeElement !== input.current) target.focus({ preventScroll: true });
    // Not scrollIntoView, which would scroll the frames around the thread too. The message's own frame shows whole.
    el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top - 4;
    // Its own scroll event finds the thread where this left it: the turn asked for stays the current one.
    scrolled.current = el.scrollTop;
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    trackTurn.current?.(key);
  }
  // The rows read back to it are drawn, and the thread has its place back (the layout effect that restores it is above).
  useLayoutEffect(() => {
    if (seeking !== undefined && turns.some(turn => turn.key === seeking && turn.message)) jumpToTurn(seeking);
  }, [turns, seeking]);
  const went = useRef<GoTo>(undefined);
  useLayoutEffect(() => {
    if (!goTo || loading || went.current === goTo) return;
    went.current = goTo;
    if (goTo.turn === undefined) return jumpToLatest();
    const start = turns.find(({ text }) => turnGiven(text) === goTo.turn);
    if (start) void goToTurn(start);
  }, [goTo, loading, turns]);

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
  function removeMention(address: string) {
    updateComposer(current => ({ ...current, mentions: current.mentions?.filter(item => item.address !== address) }));
    input.current?.focus({ preventScroll: true });
  }

  return { transport, session, location, label, ticketInputs, members, id, key, cached, history, readFailure, live, arrivals, reply, activity,
    waitingSince, replying, tools, status, loading, paging, ready, pending, paused, setDetail, backgroundAgents, openAgent,
    reveal, setReveal, locateCard, worktreeActions, setError, fileLinks, turnFailed, refreshing, distant, unseen, setOlderSentinel, api,
    thread, phone, turnPrefix, rail, trackTurn, seeking, positionKey, restoring, follow, scrolled, savePosition, followReply, runtimeModel,
    relayRefusal, relay, historyPull, historyPullUp, historyConnecting, retryHistory, streamed, speaking, measureDistance,
    jumpToLatest, messages, pendingMessage, harness, working, turns, detailCard, shownDetail, messageLocks, renderMessage,
    pendingLine, renderHead, goToTurn, composer, updateComposer, onForgetFork, harnessChoice, onManageConnections,
    readOnly, showLocation, unavailable, attachments, references, mentions, attaching, editing, sending, stopPending, stopOverdue,
    dialogs, tasks, error, usage, input, summaryId, summaryToggle, summaryOpen, setSummaryOpen, feedback, sessionOptions,
    noModels, permissions, queuedMessages, queuePanel, offline, canOperate, canFork, submit, dropQueued, retryQueued, cancelEdit,
    addAttachments, stop, canRefresh, refreshHistory, answer, state, needsConfirmation, summaryRefusal, summarize, forkPhase, showStop,
    stopDisabled, stopButton, elsewhere, place, unstarted, actions, composerOpen, composerForm, menus, textarea,
    removeReference, removeMention, showThinking, landmark, record };
}

export function readPosition(el: HTMLElement, follow: boolean): ReadingPosition {
  if (follow) return { follow, top: el.scrollTop };
  const top = el.getBoundingClientRect().top;
  const items = el.querySelectorAll<HTMLElement>('[data-message-key^="entry-"]');
  // Binary search for the first message still visible at the top edge, of those with a history entry: another is keyed by
  // its index, which a return to the session does not find.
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

export function excerpt(text: string, limit: number) {
  const characters = Array.from(text.trim().replace(/\s+/g, ' '));
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : characters.join('');
}

/** The draft a new session continues a read-only one with: its title and gist (first and latest request, latest reply). */
export function continuation(session: Session, workspace: string, removedWorkspaceLabel: string, messages: readonly Message[]): string {
  const first = messages.find(message => message.role === 'user' && message.text.trim());
  const latest = messages.findLast(message => message.role === 'user' && message.text.trim());
  const reply = messages.findLast(message => message.role === 'assistant' && message.text.trim());
  return [`继续之前的会话「${session.title}」（工作空间「${workspace}」${removedWorkspaceLabel}，原会话只读）。要点：`,
    ...first ? [`起始请求：${excerpt(sentAttachments(first.text).text, 400)}`] : [],
    ...latest && latest !== first ? [`最新请求：${excerpt(sentAttachments(latest.text).text, 400)}`] : [],
    ...reply ? [`最近回复：${excerpt(reply.text, 800)}`] : [], ''].join('\n');
}
