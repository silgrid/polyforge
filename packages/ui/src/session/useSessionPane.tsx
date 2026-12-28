import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { BackgroundTask, ContextUsage, ModelRef } from '@polyforge/contract';
import { hostBackground, onHostBackground } from '../kit/background-store.ts';
import { connectionSnapshot, subscribeConnection } from '../kit/connection-status.ts';
import { errorText, harnessFacts, harnessLabel, runtimeCapability } from '@polyforge/contract';
import type { Answer, DeliveryMode, History, ImageAttachment, Lease, Message } from '@polyforge/contract';
import { connectionLink } from '../kit/connection-status.ts';
import type { ConnectionLink } from '../kit/connection-status.ts';
import { randomUuid } from '@polyforge/contract';
import { usePullRefresh, usePullUpRefresh } from '../kit/pull-refresh.ts';
import { checkAttachmentLimits, prepareAttachments } from './SessionAttachments.tsx';
import { useFileLinks } from '../kit/FileLinks.tsx';
import { pastedFiles } from '../kit/image-attachments.ts';
import type { OpenDialog } from './SessionDialog.tsx';
import { MessageRow, StreamRate, StreamedReply } from './SessionMessage.tsx';
import type { MessageActions } from './SessionMessage.tsx';
import { TicketInputRow, TicketWordsContext, useTicketMembers } from './TicketInput.tsx';
import type { Turn } from './TurnRail.tsx';
import { TurnActivity } from './TurnActivity.tsx';
import { recentHistory } from './session-history.ts';
import { cachedHistory, keepHistory } from './history-cache.ts';
import { useSessionPermissions } from './SessionPermissions.tsx';
import { emptyToolRuns, reduceToolRuns } from './tool-runs.ts';
import type { MessageLook } from './SessionTools.tsx';
import type { ToolRun } from './tool-runs.ts';
import type { WorktreeActions } from './SubagentWorktree.tsx';
import { modelDisplay } from '../kit/model-label.ts';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { useSessionOptions } from '../kit/useSessionOptions.ts';
import { uploadSessionFile } from '../kit/session-upload.ts';
import { sessionPlace } from './session-place.ts';
import { useComposerMenus } from './ComposerMenus.tsx';
import { addMention } from './session-mentions.ts';
import type { SessionMention } from './session-mentions.ts';
import { builtinDraft, paletteCommands } from './slash-commands.ts';
import type { BuiltinCommand } from './slash-commands.ts';
import { continueMarkdownLists } from '../kit/markdown-list-continuation.ts';
import { usePhone } from '../kit/mobile-shell.ts';
import { quietTimes } from '../kit/session-time.ts';
import { sendQueue } from './send-queue.ts';
import type { QueuedMessage } from './send-queue.ts';
import { draftOf, pendingStatus, restoreDraft, takeBack } from './pending-send.ts';
import type { PendingDraft, PendingSend } from './pending-send.ts';
import { call } from '../kit/transport.ts';
import { emptyHistory } from './live/history.ts';
import type { Arrivals } from './live/history.ts';
import { emptyQueue, openLink } from './live/link.ts';
import type { SessionLink } from './live/link.ts';
import { toast } from '../kit/ui/index.ts';
import { FeedbackContext } from '../kit/feedback/context.ts';
import { reportPrompt } from './session-report.ts';
import { composeMessage, messageLimit } from './composer-state.ts';
import type { ComposerState } from './composer-state.ts';
import { readingPositions } from './reading-position.ts';
import { useThreadScroll } from './useThreadScroll.ts';
import type { PanelProps } from './session-panel-props.ts';

const noCatalog: readonly never[] = [];
const noTasks: readonly BackgroundTask[] = [];
const messageKey = (message: Message, index: number) => message.entryId !== undefined ? `entry-${message.entryId}` : `index-${index}`;

export function useSessionPane({ transport, session, connection, onSettled, onActivity, onToolEnd, composer, updateComposer, onFork, fork, onForgetFork,
  sendKey = 'enter', showThinking = true, location, harnessChoice, onManageConnections, onNewSession, readOnly, record = false, landmark = 'region',
  label = '当前会话', showLocation = true, onAnswer, placeholder, ticketInputs = false, goTo }: PanelProps) {
  const { id } = session;
  const { key } = connection;
  const workflow = session.kind === 'workflow';
  const { harnessOf } = useContext(TicketWordsContext);
  const unavailable = record ? undefined : runtimeCapability(session.harness, connection.claude, connection.harnesses);
  // Shown at once while the first read brings it up to date.
  const [cached] = useState(() => {
    const kept = cachedHistory(`${key}:${id}`);
    return kept && recentHistory(kept, readingPositions.get(`${key}:${id}`)?.anchor?.key.slice('entry-'.length));
  });
  const [history, setHistory] = useState<History>(cached ?? emptyHistory);
  // '' when the connection is down.
  const [readFailure, setReadFailure] = useState<string>();
  const [live, setLive] = useState<Message[]>([]);
  const arrivals = useRef<Arrivals>({ last: 0, of: new WeakMap() });
  const [reply] = useState(() => new StreamedReply());
  const [activity] = useState(() => new TurnActivity());
  const [streaming, setStreaming] = useState(false);
  // It has text, not thinking alone.
  const [speaking, setSpeaking] = useState(false);
  // When the host took a prompt this page sent, the model silent since.
  const [waitingSince, setWaitingSince] = useState<number>();
  // Thinking alone shows the streamed row only while 显示思考过程 is on.
  useLayoutEffect(() => {
    reply.showThinking = showThinking;
    setStreaming(reply.shows);
  }, [reply, showThinking]);
  // Whatever of it shows (hidden thinking, a call's arguments): its head has its rate.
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
  // The conversation's history and the session's controls hold still until the host answers.
  const sending = pending?.phase === 'sending';
  // Read by the stream's handlers, whose effect does not restart for the composer.
  const pendingNow = useRef(pending);
  // In the composer state App.tsx keeps per session, so it survives the remount of a tab switch.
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
  // While the page's stream is lost they stay as it last reported them.
  const tasks = useSyncExternalStore(onHostBackground, () => hostBackground().sessions.get(id)) ?? noTasks;
  // It follows the task's reports, its end included.
  const [detail, setDetail] = useState<BackgroundTask>();
  // A report the host broadcast while this view's watch is away: the open detail follows it too.
  useEffect(() => {
    setDetail(open => open && (tasks.find(task => task.taskId === open.taskId) ?? open));
  }, [tasks]);
  // They report on after their turn (SessionTools `background`).
  const backgroundAgents = useMemo(() => new Set(tasks.flatMap(task =>
    task.kind === 'agent' && task.status === 'running' && task.toolKey ? [task.toolKey] : [])), [tasks]);
  // Its background task while it runs as one, else its session by the runtime's id.
  const openAgent = useCallback((run: ToolRun) => {
    const agentId = run.agent?.agentId;
    if (!agentId) return;
    const description = run.args?.description;
    setDetail(tasks.find(task => task.taskId === agentId) ?? {
      taskId: agentId, kind: 'agent', label: typeof description === 'string' && description.trim() ? description.trim() : run.name,
      status: run.agent!.status, toolKey: run.key, detail: 'transcript', ...(run.agent!.startedAt ? { startedAt: run.agent!.startedAt } : {}),
    });
  }, [tasks]);
  // The fold that holds the card opens first, then the card.
  const [reveal, setReveal] = useState<{ key: string }>();
  // Stable, so the memoised cards keep theirs.
  const worktreeActions = useMemo<WorktreeActions>(() => ({
    read: taskId => call(transport, 'subagentWorktree', { key, id, taskId }),
    remove: taskId => call(transport, 'removeSubagentWorktree', { key, id, taskId }),
  }), [transport, key, id]);
  const [error, setError] = useState('');
  // A click's notice stays above the composer.
  const fileLinks = useFileLinks(session);
  const [streamError, setStreamError] = useState('');
  // When the turn ends, its process stays open, as a stopped turn's does.
  const [turnFailed, setTurnFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [queue, setQueue] = useState(emptyQueue);
  const [usage, setUsage] = useState<ContextUsage>();
  const [refreshing, setRefreshing] = useState(false);
  const api = useRef<SessionLink>(null);
  // Read when the stream reports: its effect does not restart for a new callback.
  const notify = useRef({ onSettled, onActivity, onToolEnd });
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
  const positionKey = `${key}:${id}`;
  useLayoutEffect(() => { notify.current = { onSettled, onActivity, onToolEnd }; }, [onSettled, onActivity, onToolEnd]);
  useLayoutEffect(() => { composerUpdate.current = updateComposer; }, [updateComposer]);
  useLayoutEffect(() => {
    pendingNow.current = pending;
  });
  useEffect(() => {
    if (!stopPending || !status.running) return;
    const timer = setTimeout(() => {
      setStopPending(false);
      setStopOverdue(true);
    }, 8_000);
    return () => clearTimeout(timer);
  }, [stopPending, status.running]);

  useEffect(() => {
    const link = openLink({ transport, address: { key, id }, record, unavailable: Boolean(unavailable), cached, reply, activity,
      pendingNow, composerUpdate, notify, toolRuns, arrivals, keepPlace: () => scroll.keepPlace(),
      view: { setHistory, setLive, setReadFailure, setLoading, setPaging, setStatus, setLeaseKnown, setReady, setStreamError, setRetrying,
        setError, setDialogs, setDetail, setQueue, setUsage, setPaused, setStopPending, setStopOverdue, setTurnFailed, setWaitingSince,
        setStreaming, setSpeaking, dispatchTools } });
    api.current = link;
    return () => {
      link.dispose();
      api.current = null;
    };
  }, [transport, key, id, unavailable, session.harness, reply, record]);

  useEffect(() => { api.current?.placed(pending); }, [pending]);

  const sessionOptions = useSessionOptions(transport, key, id, `${session.harness}\n${session.cwd}`,
    !record && !unavailable && !session.archived, leaseKnown, status.running);
  // With no model to start the runtime with, a send could only fail; the hint under the composer says why.
  const { noModels } = sessionOptions;
  // Model names come from the catalog only once a menu has read it; until then a reply shows its model ID.
  const catalogModels = sessionOptions.value?.catalog?.models ?? noCatalog;
  // A reply still streaming has no model of its own yet: the runtime's is the one writing it.
  const runtimeModel = sessionOptions.value?.runtime.model;
  const permissions = useSessionPermissions(id, !record && !unavailable && !session.archived && !workflow, status.running);
  // Kept across a reload (send-queue.ts).
  const outbox = sendQueue();
  const queued = useSyncExternalStore(outbox.subscribe, () => outbox.list(id));
  const queuedMessages = pending?.direct ? queued.filter(entry => entry.requestId !== pending.requestId) : queued;
  useEffect(() => { if (!pending) api.current?.freed(); }, [pending]);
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
  // Its ticket may go on before the receipt comes: every other send waits.
  const [answering, setAnswering] = useState(false);
  const canCompose = !answering && !record && !unavailable && !session.archived && !loading && !status.awaiting && !attaching && !stopping &&
    !stopPending && !resuming && !sessionOptions.saving;
  const canSubmit = canCompose && !retrying && !streamError;
  // What cannot go at once waits in the queue, in order.
  const free = !pending && !queuedMessages.length;
  const canSend = canCompose && !status.running;
  const canOperate = canSubmit && !status.running && leaseKnown && !dialogs.length && free;
  const forkAllowed = session.harness !== 'unknown' && harnessFacts[session.harness].features.fork;
  const canFork = canOperate && forkAllowed && !workflow;
  const canDeliver = canCompose && status.running;
  const hasDraft = Boolean(draft.trim() || attachments.length || references.length || mentions?.length);
  // /compact goes as the message it is: the host compacts a Pi session on it (adapters/pi.ts) and Claude Code reads it
  // itself.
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
  /** `command`: sent in place of the draft. */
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
    updateComposer(current => ({
      ...current,
      draft: current.draft === sent.draft ? '' : current.draft,
      attachments: current.attachments === sent.attachments ? [] : current.attachments,
      references: current.references === sent.references ? [] : current.references,
      mentions: current.mentions === sent.mentions ? undefined : current.mentions,
      editing: current.editing === sent.editing ? undefined : current.editing,
    }));
    scroll.followEnd();
    setError('');
    setPaused(false);
    enqueue({ requestId, text, images, kind: delivery ?? 'prompt', ...(sent.editing !== undefined && { editOf: sent.editing }) }, restore);
  }

  /** `again`: 「重试」, before the ones that waited for it. */
  function enqueue(message: Pick<QueuedMessage, 'requestId' | 'text' | 'images' | 'kind' | 'editOf'>, restore: PendingDraft, again = false) {
    const direct = message.kind === 'prompt' && !offline && canSubmit && (free || again);
    outbox.add({ ...message, session: id, state: 'held' }, again, restore, direct);
    void api.current?.flush();
  }

  /** Undefined when it can. */
  function relayRefusal(): string | undefined {
    return !api.current || !(status.running ? canDeliver : canSend && !noModels && !switching) ? '主会话现在不能发送消息。' : undefined;
  }

  /** Sends text outside the composer's draft. */
  function sendOutsideDraft(requestId: string, text: string, delivery?: DeliveryMode) {
    const restore: PendingDraft = { draft: text, attachments: [], references: [] };
    scroll.followEnd();
    setError('');
    enqueue({ requestId, text, images: [], kind: delivery ?? 'prompt' }, restore);
  }

  /** `text` goes as the main session's own message, the composer's draft left as it is. Answers why it did not go. */
  function relay(text: string): string | undefined {
    const delivery: DeliveryMode | undefined = status.running ? 'steer' : undefined;
    const notReady = relayRefusal();
    if (notReady || !api.current) return notReady;
    sendOutsideDraft(randomUuid(), text, delivery);
  }

  /** `sent` leaves the end of the conversation, which the queue finds free at once, not at the next render. */
  function clearPending(sent: PendingSend, change = (current: ComposerState) => current) {
    pendingNow.current = undefined;
    updateComposer(current => current.pending?.requestId === sent.requestId ? { ...change(current), pending: undefined } : current);
  }

  /** As a new request: the host may have answered the first one. */
  function retry() {
    if (!pending || (pending.phase !== 'failed' && pending.phase !== 'unknown')) return;
    const { text, images, editOf } = pending;
    clearPending(pending);
    enqueue({ requestId: randomUuid(), text, images, kind: status.running ? 'steer' : 'prompt',
      ...(!status.running && editOf !== undefined && { editOf }) }, pending.restore, true);
  }
  const canRetry = Boolean(pending) && canCompose && (status.running || !noModels);

  function restore() {
    if (!pending) return;
    clearPending(pending, current => restoreDraft(current, pending.restore, pending.phase === 'unknown'));
    setError('');
    input.current?.focus({ preventScroll: true });
    void api.current?.flush();
  }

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

  /** A new request takes its place. */
  function retryQueued(entry: QueuedMessage) {
    if (entry.state !== 'failed') return;
    outbox.update(id, entry.requestId, { requestId: randomUuid(), state: 'held', error: undefined, went: undefined });
    void api.current?.flush();
  }

  /** Sending it continues the session from before the message. */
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
      // No echo in the read and no turn that could still take the message in: it did not go. While a turn runs it stays
      // unknown.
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

  // On a phone past its bottom, the newest end, as its top loads older rows. Not while a message is being sent: an
  // edit's view continues from before the message until the turn settles.
  const historyReady = !loading && !paging && !sending;
  const canRefresh = historyReady && !retrying && !refreshing;
  function refreshHistory() {
    setRefreshing(true);
    void refresh().finally(() => setRefreshing(false));
  }
  const historyPull = usePullRefresh(canRefresh && !phone, refreshHistory);
  // A read may finish before a finger that is already pulling lifts; only the release can start another read.
  const historyPullUp = usePullUpRefresh(historyReady && phone, () => { if (canRefresh) refreshHistory(); });
  function retryHistory() {
    setReadFailure(undefined);
    setLoading(true);
    void refresh();
  }
  useEffect(() => { if (history !== emptyHistory) keepHistory(`${key}:${id}`, history); }, [history, key, id]);
  // A lost live connection is the page's connection bar's to say (ConnectionBar.tsx), not this pane's: the pane reports
  // it as its `session` link, and the bar's 「立即重试」 runs the pane's refresh, also between its own tries.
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

  async function answer(request: OpenDialog, value: Answer) {
    if (!api.current) throw new Error('会话已切换。');
    await api.current.answer(request, value);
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
  const scroll = useThreadScroll({ positionKey, cached: Boolean(cached), history, live, streaming, tools, loading, paging, status, offline, turns,
    goTo, input, older: from => api.current?.older(from) });
  const { thread, follow, turnPrefix, turnTarget } = scroll;
  const historyConnecting = phone && retrying && !scroll.distant;
  // The status is the card's for a sub-agent no background task reports on (a foreground one, one that already ended).
  // Its latest run counts: a sub-agent woken after its end runs again in a later turn.
  const detailCard = detail?.toolKey ? (tools.current.get(detail.toolKey) ?? tools.previous.findLast(run => run.key === detail.toolKey)
    ?? history.tools.findLast(tool => tool.key === detail.toolKey)) : undefined;
  const cardStatus = detailCard?.agent?.status;
  const shownDetail = detail?.kind === 'agent' && detail.status === 'running' && !tasks.some(task => task.taskId === detail.taskId) && cardStatus
    ? { ...detail, status: cardStatus } : detail;
  // The host lists the runtime's steers and follow-ups without their request IDs: more than this page sent came from
  // another page.
  const fromHere = (kind: 'steer' | 'followUp') => queuedMessages.filter(entry => entry.state === 'delivered' && entry.kind === kind).length;
  const elsewhere = status.running
    ? Math.max(0, queue.steeringCount - fromHere('steer')) + Math.max(0, queue.followUpCount - fromHere('followUp')) : 0;
  // On a phone no key sends: Enter breaks the line and the buttons name no key.
  const sendShortcut = phone ? undefined : sendKey === 'modifier' ? 'Ctrl/⌘+Enter' : 'Enter';
  const sendKeys = phone ? undefined : sendKey === 'modifier' ? 'Control+Enter Meta+Enter' : 'Enter';
  const keyed = (title: string, key?: string) => key ? `${title}（${key}）` : title;
  const followUpKeys = !phone ? 'Alt+Enter' : undefined;
  const place = sessionPlace(location, session.cwd, harness);
  // Before the first message the Harness can still change: the conversation then starts in a session of the other one.
  const unstarted = !loading && readFailure === undefined && !history.hasMore && !messages.length && !streaming && !status.running && !status.awaiting && !pending;
  // While the chip moves this tab to another Harness, a send would start the session being left (and deleted).
  const switching = unstarted && Boolean(harnessChoice?.busy);
  // In the order the confirm popover names them.
  const summaryRefusal = status.running || status.awaiting ? '会话正在运行'
    : unavailable || session.archived || readOnly ? '此会话不能发消息'
    : offline ? '连接已断开'
    : !(canSend && !noModels && !switching && free && !onAnswer) ? '现在不能发消息'
    : undefined;
  /** '' or undefined when no summary came. */
  function summarize(): Promise<string | undefined> {
    if (summaryRefusal || !api.current) return Promise.resolve(undefined);
    const requestId = randomUuid();
    const summary = api.current.summary(requestId);
    sendOutsideDraft(requestId, reportPrompt);
    return summary;
  }
  const actions = <div className="session-send-group">
    <div className="session-actions">
      {/* Only while a turn runs: a steer goes into the turn, a follow-up after it. */}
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
    // One line beside 引导, 排队 and 停止 on a 360 px phone.
    ? session.harness === 'pi' ? '引导或排队消息…' : '输入以引导…'
    // A phone's box (360–412 px) shows the words whole only in their short form.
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

  const renderHead = useCallback((model?: ModelRef, streaming = false) => {
    const shown = model && modelDisplay(catalogModels, model);
    return <div className="session-turn-head">
      <h2>{harness}{shown && <span className="session-model-name" title={shown.title}>/{shown.name}</span>}</h2>
      {streaming && <StreamRate reply={reply} activity={activity} />}
    </div>;
  }, [activity, catalogModels, harness, reply]);
  const locateCard = useCallback((key: string) => setReveal({ key }), []);

  // The card's fold opens on this render, then the card.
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
    reveal, setReveal, locateCard, worktreeActions, setError, fileLinks, turnFailed, refreshing, scroll, api, phone, positionKey, runtimeModel,
    relayRefusal, relay, historyPull, historyPullUp, historyConnecting, retryHistory, streaming, speaking,
    messages, pendingMessage, harness, working, turns, detailCard, shownDetail, messageLocks, renderMessage,
    pendingLine, renderHead, composer, updateComposer, onForgetFork, harnessChoice, onManageConnections,
    readOnly, showLocation, unavailable, attachments, references, mentions, attaching, editing, sending, stopPending, stopOverdue,
    dialogs, tasks, error, usage, input, summaryId, summaryToggle, summaryOpen, setSummaryOpen, feedback, sessionOptions,
    noModels, permissions, queuedMessages, queuePanel, offline, canOperate, canFork, submit, dropQueued, retryQueued, cancelEdit,
    addAttachments, stop, canRefresh, refreshHistory, answer, state, needsConfirmation, summaryRefusal, summarize, forkPhase, showStop,
    stopDisabled, stopButton, elsewhere, place, unstarted, actions, composerOpen, composerForm, menus, textarea,
    removeReference, removeMention, showThinking, landmark, record };
}
