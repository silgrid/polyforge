import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { BackgroundTask, ContextUsage } from '@polyforge/contract';
import { hostBackground, onHostBackground } from '../kit/background-store.ts';
import { connectionSnapshot, subscribeConnection } from '../kit/connection-status.ts';
import { errorText, harnessFacts, harnessLabel, reloadable, runtimeCapability, sessionBusyText } from '@polyforge/contract';
import type { Answer, DeliveryMode, History, ImageAttachment, Lease, Message, Session } from '@polyforge/contract';
import { connectionLink } from '../kit/connection-status.ts';
import type { ConnectionLink } from '../kit/connection-status.ts';
import { randomUuid } from '@polyforge/contract';
import { usePullRefresh, usePullUpRefresh } from '../kit/pull-refresh.ts';
import { checkAttachmentLimits, prepareAttachments } from './SessionAttachments.tsx';
import { useFileLinks } from '../kit/FileLinks.tsx';
import type { OpenDialog } from './SessionDialog.tsx';
import { StreamedReply } from './SessionMessage.tsx';
import type { MessageActions } from './SessionMessage.tsx';
import { TicketWordsContext, useTicketMembers } from './TicketInput.tsx';
import type { Turn } from './TurnRail.tsx';
import { TurnActivity } from './TurnActivity.tsx';
import { recentHistory } from './session-history.ts';
import { cachedHistory, keepHistory } from './history-cache.ts';
import { useSessionPermissions } from './SessionPermissions.tsx';
import { emptyToolRuns, reduceToolRuns } from './tool-runs.ts';
import type { ToolRun } from './tool-runs.ts';
import type { WorktreeActions } from './SubagentWorktree.tsx';
import { useSessionOptions } from '../models/useSessionOptions.ts';
import type { HarnessChoice } from '../models/model-controls.tsx';
import { uploadSessionFile } from '../kit/session-upload.ts';
import { sessionPlace } from './session-place.ts';
import { useComposerMenus } from './ComposerMenus.tsx';
import { addMention } from './session-mentions.ts';
import type { SessionMention } from './session-mentions.ts';
import { builtinDraft, paletteCommands } from './slash-commands.ts';
import type { BuiltinCommand } from './slash-commands.ts';
import { continueMarkdownLists } from '../kit/markdown-list-continuation.ts';
import { usePhone } from '../kit/mobile-shell.ts';
import { sendQueue } from './send-queue.ts';
import type { QueuedMessage } from './send-queue.ts';
import { draftOf, lastTold, restoreDraft, takeBack } from './pending-send.ts';
import type { PendingDraft, PendingSend } from './pending-send.ts';
import { call } from '../kit/transport.ts';
import { emptyHistory } from './live/history.ts';
import type { Arrivals } from './live/history.ts';
import { emptyQueue, openLink } from './live/link.ts';
import type { SessionLink } from './live/link.ts';
import { toast } from '../kit/ui/index.ts';
import { FeedbackContext } from '../kit/feedback/context.ts';
import type { Handover, HandoverChange } from './Handover.tsx';
import { startedTitles } from './started-session.ts';
import { useStartedWork } from './StartedSessions.tsx';
import { heirOf } from './model/session-groups.ts';
import { resultNotice } from './notice-card.ts';
import { reportPrompt } from './session-report.ts';
import { onSessionReloaded, reloadSession } from './session-reload.ts';
import { appendedDraft, composeMessage, messageLimit } from './composer-state.ts';
import type { ComposerState } from './composer-state.ts';
import { readQuoted, splitLetter } from './quoted-message.ts';
import { messageKey, readingPositions } from './reading-position.ts';
import { useThreadScroll } from './useThreadScroll.ts';
import { forkUnknownText } from './session-panel-props.ts';
import type { PanelProps } from './session-panel-props.ts';

const noCatalog: readonly never[] = [];
const noTasks: readonly BackgroundTask[] = [];

export function useSessionPane({ transport, session, connection, onSettled, onActivity, onToolEnd, onBeforeSend, composer, updateComposer, onFork, fork, onForgetFork, onHandover,
  sendKey = 'enter', showThinking = true, location, harnessChoice, onManageConnections, onLetterLeft, onNewSession, readOnly, record = false, landmark = 'region',
  label = '当前会话', showLocation = true, onAnswer, placeholder, ticketInputs = false, goTo, onOpenSession }: PanelProps) {
  const { id } = session;
  const { key } = connection;
  const workflow = session.kind === 'workflow';
  const { harnessOf } = useContext(TicketWordsContext);
  const unavailable = record ? undefined : runtimeCapability(session.harness, connection.claude, connection.harnesses);
  const [cached] = useState(() => {
    const kept = cachedHistory(`${key}:${id}`);
    return kept && recentHistory(kept, readingPositions.get(`${key}:${id}`)?.anchor?.key.slice('entry-'.length));
  });
  const [history, setHistory] = useState<History>(cached ?? emptyHistory);
  const [readFailure, setReadFailure] = useState<string>();
  const [live, setLive] = useState<Message[]>([]);
  const arrivals = useRef<Arrivals>({ last: 0, of: new WeakMap() });
  const [reply] = useState(() => new StreamedReply());
  const [activity] = useState(() => new TurnActivity());
  const [streaming, setStreaming] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [waitingSince, setWaitingSince] = useState<number>();
  useLayoutEffect(() => {
    reply.showThinking = showThinking;
    setStreaming(reply.shows);
  }, [reply, showThinking]);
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
  const { draft, letter, letterCount, attachments, references, mentions, attaching, editing, pending } = composer;
  const sending = pending?.phase === 'sending';
  const pendingNow = useRef(pending);
  const paused = Boolean(composer.paused), turnFailed = Boolean(composer.turnFailed);
  const composerUpdate = useRef(updateComposer);
  const mark = (name: 'paused' | 'turnFailed') => (value: boolean) =>
    composerUpdate.current(current => Boolean(current[name]) === value ? current : { ...current, [name]: value });
  const setPaused = mark('paused'), setTurnFailed = mark('turnFailed');
  const adding = useRef(false);
  const [resuming, setResuming] = useState(false);
  const [resumeFailed, setResumeFailed] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopPending, setStopPending] = useState(false);
  const [stopOverdue, setStopOverdue] = useState(false);
  const [dialogs, setDialogs] = useState<OpenDialog[]>([]);
  const tasks = useSyncExternalStore(onHostBackground, () => hostBackground().sessions.get(id)) ?? noTasks;
  const [detail, setDetail] = useState<BackgroundTask>();
  const [given, setGiven] = useState<string>();
  useEffect(() => {
    setDetail(open => open && (tasks.find(task => task.taskId === open.taskId) ?? open));
  }, [tasks]);
  const backgroundAgents = useMemo(() => new Set(tasks.flatMap(task =>
    task.kind === 'agent' && task.status === 'running' && task.toolKey ? [task.toolKey] : [])), [tasks]);
  const openAgent = useCallback((run: ToolRun) => {
    const agentId = run.agent?.agentId;
    if (!agentId) return;
    const description = run.args?.description;
    setDetail(tasks.find(task => task.taskId === agentId) ?? {
      taskId: agentId, kind: 'agent', label: typeof description === 'string' && description.trim() ? description.trim() : run.name,
      status: run.agent!.status, toolKey: run.key, detail: 'transcript', ...(run.agent!.startedAt ? { startedAt: run.agent!.startedAt } : {}),
    });
  }, [tasks]);
  const [reveal, setReveal] = useState<{ key: string }>();
  const worktreeActions = useMemo<WorktreeActions>(() => ({
    read: taskId => call(transport, 'subagentWorktree', { key, id, taskId }),
    remove: taskId => call(transport, 'removeSubagentWorktree', { key, id, taskId }),
  }), [transport, key, id]);
  const [error, setError] = useState('');
  const fileLinks = useFileLinks(session);
  const [streamError, setStreamError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [queue, setQueue] = useState(emptyQueue);
  const [usage, setUsage] = useState<ContextUsage>();
  const [refreshing, setRefreshing] = useState(false);
  const api = useRef<SessionLink>(null);
  const notify = useRef({ onSettled, onActivity, onToolEnd });
  const input = useRef<HTMLTextAreaElement>(null);
  const phone = usePhone();
  const inputRef = useCallback((element: HTMLTextAreaElement | null) => {
    input.current = element;
    const detach = continueMarkdownLists(element);
    return () => {
      input.current = null;
      detach?.();
    };
  }, []);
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

  const listed = `${connection.list.running.includes(id)} ${session.lastMessageAt}`, lastListed = useRef(listed);
  useEffect(() => {
    if (lastListed.current === listed) return;
    lastListed.current = listed;
    void api.current?.listChanged();
  }, [listed]);
  useEffect(() => { api.current?.placed(pending); }, [pending]);
  useEffect(() => onSessionReloaded(reloaded => { if (reloaded === id) void api.current?.reloaded(); }), [id]);

  const sessionOptions = useSessionOptions(transport, key, id, `${session.harness}\n${session.cwd}\n${workflow || ticketInputs}`,
    !record && !unavailable && !session.archived, leaseKnown, status.running || status.awaiting);
  const catalogModels = sessionOptions.value?.catalog?.models ?? noCatalog;
  const runtimeModel = sessionOptions.value?.runtime.model;
  const permissions = useSessionPermissions(id, !record && !unavailable && !session.archived && !workflow, status.running);
  const outbox = sendQueue();
  const queued = useSyncExternalStore(outbox.subscribe, () => outbox.list(id));
  const queuedMessages = pending?.direct || pending?.harness ? queued.filter(entry => entry.requestId !== pending.requestId) : queued;
  const nextHarness = composer.harness ?? pending?.harness ?? queuedMessages.find(entry => entry.harness)?.harness;
  const changing = pending?.phase === 'sending' && Boolean(pending.harness);
  const modelless = sessionOptions.noModels, noModels = modelless && !nextHarness;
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
  const [answering, setAnswering] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const canCompose = !answering && !preparing && !record && !unavailable && !session.archived && !loading && !status.awaiting && !attaching && !stopping &&
    !stopPending && !resuming && !sessionOptions.saving;
  const canSubmit = canCompose && !retrying && !streamError;
  const free = !pending && !queuedMessages.length;
  const canSend = canCompose && !status.running;
  const canOperate = canSubmit && !status.running && leaseKnown && !dialogs.length && free;
  const forkAllowed = session.harness !== 'unknown' && harnessFacts[session.harness].features.fork;
  const canDeliver = canCompose && status.running;
  const hasDraft = Boolean(letter || draft.trim() || attachments.length || references.length || mentions?.length);
  const ownCommands = paletteCommands([], { canCreate: Boolean(onNewSession), canReload: reloadable(session.harness) });
  const clearDraft = () => updateComposer(current => ({ ...current, draft: '' }));
  function runCommand(name: BuiltinCommand['name']) {
    if (name === 'compact') { void submit(undefined, '/compact'); return; }
    clearDraft();
    if (name === 'new') { onNewSession?.(); return; }
    if (name === 'reload') { void reloadSession(transport, key, id); return; }
    const picker = composerForm.current?.querySelector<HTMLButtonElement>('[data-picker="model"]');
    if (!picker || picker.disabled) toast('现在不能切换模型，请等会话空闲后再试。');
    else picker.click();
  }
  async function submitAnswer(give: NonNullable<typeof onAnswer>) {
    if (answering || !draft.trim()) return;
    if (attaching || letter || attachments.length || references.length || mentions?.length) {
      setError(`正式答复只收文字：请先移除${letter ? '来信、' : ''}附件${mentions?.length ? '、记忆引用和要联系的会话' : '和记忆引用'}。`);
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
  async function submit(delivery?: DeliveryMode, command?: string) {
    if (onAnswer && command === undefined) return submitAnswer(onAnswer);
    const body = command ?? draft;
    const attached = Boolean(letter) || attachments.length > 0 || references.length > 0 || Boolean(mentions?.length);
    const own = builtinDraft(body, ownCommands);
    if (own && own.name !== 'compact' && !attached) { runCommand(own.name); return; }
    if (own?.name === 'compact') {
      if (delivery || status.running) {
        setError('当前回复结束后才能压缩上下文。');
        return;
      }
      if (attached) {
        setError(`压缩上下文不能带${letter ? '来信、' : ''}${mentions?.length ? '附件、记忆引用或要联系的会话' : '附件或记忆引用'}：请先移除它们，或改成普通消息发送。`);
        return;
      }
      const refused = await menus.compactRefusal();
      if (refused) {
        setError(`此会话不能压缩上下文：${refused}`);
        return;
      }
    }
    if (!(delivery ? canDeliver : canSend && !noModels && !switching) || (command === undefined && !hasDraft) || !api.current || sessionOptions.savingRef.current) return;
    const sent = { draft, letter, attachments, references, mentions, editing: delivery ? undefined : editing, harness: delivery || own ? undefined : composer.harness };
    const text = composeMessage((letter ?? '') + body, attachments, references, mentions);
    if (text.length > messageLimit) {
      setError('消息超过 100,000 字符，请缩短草稿或移除记忆引用。');
      return;
    }
    if (onBeforeSend) {
      setPreparing(true);
      const refused = await onBeforeSend();
      setPreparing(false);
      if (refused) setError(refused);
      if (refused || !api.current) return;
    }
    const images: ImageAttachment[] = attachments.flatMap(item => item.kind === 'image' ? [item.image] : []);
    const requestId = randomUuid();
    const restore: PendingDraft = { draft: sent.draft, attachments: sent.attachments, references: sent.references,
      ...(sent.letter && { letter: sent.letter }), ...(sent.mentions && { mentions: sent.mentions }), ...(sent.editing !== undefined && { editing: sent.editing }) };
    updateComposer(current => ({
      ...current,
      draft: current.draft === sent.draft ? '' : current.draft,
      ...(current.letter === sent.letter && { letter: undefined, letterCount: undefined }),
      attachments: current.attachments === sent.attachments ? [] : current.attachments,
      references: current.references === sent.references ? [] : current.references,
      mentions: current.mentions === sent.mentions ? undefined : current.mentions,
      editing: current.editing === sent.editing ? undefined : current.editing,
      harness: sent.harness ? undefined : current.harness,
    }));
    scroll.followEnd();
    setError('');
    setPaused(false);
    enqueue({ requestId, text, images, kind: delivery ?? 'prompt', ...(sent.editing !== undefined && { editOf: sent.editing }), ...(sent.harness && { harness: sent.harness }) }, restore);
  }

  function enqueue(message: Pick<QueuedMessage, 'requestId' | 'text' | 'images' | 'kind' | 'editOf' | 'harness' | 'stops'>, restore: PendingDraft, again = false) {
    const direct = message.kind === 'prompt' && !offline && canSubmit && (free || again);
    outbox.add({ ...message, session: id, state: 'held' }, again, restore, direct);
    void api.current?.flush();
  }

  function letterOut(left?: string, next?: string) {
    const signalOf = (text?: string) => text && readQuoted(text)!.signal;
    const signal = signalOf(left);
    if (signal && signal !== signalOf(next)) onLetterLeft?.(signal);
  }

  function relayRefusal(): string | undefined {
    return !api.current || !(status.running ? canDeliver : canSend && !modelless && !switching) ? '主会话现在不能发送消息。' : undefined;
  }

  function sendOutsideDraft(requestId: string, text: string, delivery?: DeliveryMode) {
    const restore: PendingDraft = { draft: text, attachments: [], references: [] };
    scroll.followEnd();
    setError('');
    enqueue({ requestId, text, images: [], kind: delivery ?? 'prompt' }, restore);
  }

  function relay(text: string): string | undefined {
    const delivery: DeliveryMode | undefined = status.running ? 'steer' : undefined;
    const notReady = relayRefusal();
    if (notReady || !api.current) return notReady;
    sendOutsideDraft(randomUuid(), text, delivery);
  }

  function clearPending(sent: PendingSend, change = (current: ComposerState) => current) {
    pendingNow.current = undefined;
    updateComposer(current => current.pending?.requestId === sent.requestId ? { ...change(current), pending: undefined } : current);
  }

  function retry(stops?: string[]) {
    if (!pending || (pending.phase !== 'failed' && pending.phase !== 'unknown')) return;
    const { text, images, editOf, harness } = pending;
    clearPending(pending);
    enqueue({ requestId: randomUuid(), text, images, kind: status.running ? 'steer' : 'prompt',
      ...(!status.running && editOf !== undefined && { editOf }), ...(harness && { harness, stops }) }, pending.restore, true);
    outbox.remove(id, pending.requestId);
  }
  const canRetry = Boolean(pending) && canCompose && (pending?.harness ? !status.running : status.running || !modelless);

  function restore(stay = false) {
    if (!pending) return;
    if (letter) letterOut(pending.restore.letter, letter);
    clearPending(pending, current => ({ ...restoreDraft(current, pending.restore, pending.phase === 'unknown'), harness: stay ? undefined : pending.harness ?? current.harness }));
    outbox.remove(id, pending.requestId);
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
    if (letter || !recall) letterOut(draft.letter, letter);
    if (recall) {
      updateComposer(current => ({ ...restoreDraft(current, draft, entry.state === 'unknown' || Boolean(entry.went)), harness: entry.harness ?? current.harness }));
      input.current?.focus({ preventScroll: true });
    }
    void api.current?.flush();
  }

  function retryQueued(entry: QueuedMessage) {
    if (entry.state !== 'failed') return;
    outbox.update(id, entry.requestId, { requestId: randomUuid(), state: 'held', error: undefined, went: undefined });
    void api.current?.flush();
  }

  function editFrom(message: Message) {
    if (!message.entryId) return;
    const entryId = message.entryId;
    const words = splitLetter(message.text);
    letterOut(letter, words.letter);
    updateComposer(current => ({ ...current, letter: undefined, letterCount: undefined, ...words, editing: entryId }));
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
      updateComposer(current => current.attaching ? { ...current, attachments: [...current.attachments, ...added] } : current);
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
      if (api.current?.idle()) {
        updateComposer(current => current.pending?.phase === 'unknown'
          ? { ...current, pending: { ...current.pending, phase: 'failed', checked: true, error: '历史里没有这条消息，确认后可重试。' } } : current);
        for (const entry of outbox.list(id)) {
          if (entry.state === 'unknown') outbox.update(id, entry.requestId, { state: 'failed', error: entry.error ?? '历史里没有这条消息，确认后可重试。' });
        }
      }
      void sessionOptions.refresh();
    }
  }

  const historyReady = !loading && !paging && !sending;
  const canRefresh = historyReady && !retrying && !refreshing;
  function refreshHistory() {
    setRefreshing(true);
    void refresh().finally(() => setRefreshing(false));
  }
  const historyPull = usePullRefresh(canRefresh && !phone, refreshHistory);
  const historyPullUp = usePullUpRefresh(historyReady && phone, () => { if (canRefresh) refreshHistory(); });
  function retryHistory() {
    setReadFailure(undefined);
    setLoading(true);
    void refresh();
  }
  useEffect(() => { if (history !== emptyHistory) keepHistory(`${key}:${id}`, history); }, [history, key, id]);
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
  const known: Session['harness'] = session.harness === 'unknown' ? harnessOf?.(id) ?? 'unknown' : session.harness;
  const harness = known === 'pi' ? 'pi' : harnessLabel(known);
  const titles = useMemo(() => startedTitles(id, connection.list.sessions), [id, connection.list.sessions]);
  const cards = useStartedWork(id, connection, titles, messages), started = cards.filter(({ row }) => !row.archived);
  const state = status.awaiting ? '等待权限或输入' : status.running ? '运行中' : paused ? '已暂停' : '空闲';
  const needsConfirmation = status.awaiting && dialogs.some(({ dialog }) => dialog.method === 'confirm');
  const working = status.running && !status.awaiting;
  const forkPhase = fork?.phase;
  const showStop = status.running || stopping || changing;
  const stopDisabled = stopping || stopPending;
  const startedShown = JSON.stringify([[...titles],
    cards.map(({ row: { id, harness, agent }, at, state, conclusion }) => [id, harness, agent?.name, at, state, conclusion])]);
  const startedSessions = useMemo(() => {
    const cardOf = (from: string) => { const latest = heirOf(connection.list.sessions, from); return cards.find(({ row }) => row.id === latest); };
    return { cards, cardOf, titles, open(from: string) {
      const card = cardOf(from);
      return card && !card.row.archived ? () => { setDetail(undefined); setGiven(card.row.id); } : undefined;
    } };
  }, [startedShown]);
  const members = useTicketMembers(messages, ticketInputs);
  const turns = useMemo<Turn[]>(() => [...new Map<string, Turn>([
    ...(history.turns ?? []).filter(turn => !resultNotice({ role: 'user', ...turn }, startedSessions.titles)).map(({ entryId, text, requestId }): [string, Turn] => [`entry-${entryId}`, { key: `entry-${entryId}`, entryId, text, requestId }]),
    ...messages.flatMap((message, index): [string, Turn][] => {
      const key = messageKey(message, index);
      return message.role === 'user' && !resultNotice(message, startedSessions.titles) ? [[key, { key, entryId: message.entryId, text: message.text, message, requestId: message.requestId }]] : [];
    }),
  ]).values()], [history.turns, messages, startedSessions]);
  const locateCard = useCallback((key: string) => setReveal({ key }), []);
  const scroll = useThreadScroll({ positionKey, cached: Boolean(cached), history, live, streaming, tools, loading, historyFailed: readFailure !== undefined, paging, status, offline, turns,
    goTo, onCard: locateCard, input, older: from => api.current?.older(from) });
  const { thread, follow } = scroll;
  const historyConnecting = phone && retrying && !scroll.distant;
  const detailCard = detail?.toolKey ? (tools.current.get(detail.toolKey) ?? tools.previous.findLast(run => run.key === detail.toolKey)
    ?? history.tools.findLast(tool => tool.key === detail.toolKey)) : undefined;
  const cardStatus = detailCard?.agent?.status;
  const shownDetail = detail?.kind === 'agent' && detail.status === 'running' && !tasks.some(task => task.taskId === detail.taskId) && cardStatus
    ? { ...detail, status: cardStatus } : detail;
  const fromHere = (kind: 'steer' | 'followUp') => queuedMessages.filter(entry => entry.state === 'delivered' && entry.kind === kind).length;
  const elsewhere = status.running
    ? Math.max(0, queue.steeringCount - fromHere('steer')) + Math.max(0, queue.followUpCount - fromHere('followUp')) : 0;
  const place = sessionPlace(location, session.cwd, harness);
  const unstarted = !loading && readFailure === undefined && !history.hasMore && !messages.length && !streaming && !status.running && !status.awaiting && !pending;
  const switching = unstarted && Boolean(harnessChoice?.busy);
  const backgroundWork = tasks.some(task => task.kind !== 'cron');
  const busyWhy = (action: string, stopsWork = false) =>
    status.awaiting || dialogs.length || onAnswer ? sessionBusyText('awaiting-input', action)
    : offline ? '连接断了，连上后再试。'
    : status.running ? sessionBusyText('turn-running', action)
    : forkPhase === 'submitting' ? '正在创建新会话…'
    : !free ? '还有消息没发出去，发完再试。'
    : !canOperate ? sessionBusyText('session-busy', action)
    : stopsWork && backgroundWork ? sessionBusyText('background-work', action) : undefined;
  const summaryRefusal = unavailable || session.archived || readOnly ? '此会话不能发消息'
    : busyWhy('总结') ?? (modelless || switching ? '现在不能发消息' : undefined);
  function summarize(): Promise<string | undefined> {
    if (summaryRefusal || !api.current) return Promise.resolve(undefined);
    const requestId = randomUuid();
    const summary = api.current.summary(requestId);
    sendOutsideDraft(requestId, reportPrompt);
    return summary;
  }
  const editWhy = composer.harness ? `已选了换到 ${harnessLabel(composer.harness)}，先选回来再编辑。` : busyWhy('从此处编辑', true);
  const forkWhy = busyWhy('新开会话') ?? (fork ? forkUnknownText : undefined);
  const messageLocks = useMemo(() => ({ edit: editWhy, fork: forkWhy }), [editWhy, forkWhy]);
  const givenNow = given && heirOf(connection.list.sessions, given), shownStarted = started.find(({ row }) => row.id === givenNow);
  const [ownNote, setOwnNote] = useState(false);
  const change = (wanted: HandoverChange) => void onHandover!(wanted).catch(failure => toast(errorText(failure), { tone: 'error' }));
  const handover: Handover | undefined = !onHandover || loading || session.archived || session.startedBy || unavailable || !messages.length ? undefined : {
    now: session.handover, said: session.messageCount, bytes: session.age?.bytes, own: ownNote, choice: harnessChoice, timers: tasks.filter(task => task.kind === 'cron').map(task => task.label),
    start: () => modelless ? setOwnNote(true) : change({ type: 'handover' }), cancel: () => change({ type: 'cancel_handover' }), write: setOwnNote,
    keep: text => updateComposer(current => ({ ...current, draft: appendedDraft(current.draft, text) })),
    confirm: (text, harness) => onHandover({ type: 'handover', text, ...(harness && { harness }) }),
  };
  const modelOut = session.archived || unavailable || !onHandover || status.running || sending ? undefined : session.modelOut;
  const nextModel = async () => {
    const ask = (asked?: PendingSend['asked']) => updateComposer(current => current.pending?.phase === 'failed' ? { ...current, pending: { ...current.pending, asked } } : current);
    ask({ in: id, after: lastTold(messages)?.entryId });
    try { await onHandover!({ type: 'next_model' }); } catch (failure) { ask(); throw failure; }
    void api.current?.wentOn();
    void sessionOptions.refresh();
  };
  const pickHarness: HarnessChoice | undefined = !harnessChoice || session.startedBy ? undefined : unstarted ? harnessChoice : { ...harnessChoice, busy: false, forNextTurn: Boolean(nextHarness),
    current: nextHarness ?? harnessChoice.current, choose: id => updateComposer(current => ({ ...current, harness: id === session.harness ? undefined : id })),
    options: harnessChoice.options.map(option => option.id === session.harness ? { ...option, blocked: undefined } : { ...option, blocked: option.blocked ?? (editing ? '先取消编辑'
      : option.id === 'antigravity' && permissions.value?.requested.access.network === 'off' ? '这个会话不能联网，它做不到' : undefined) }) };
  const composerOpen = !record && !unavailable && (!session.archived || status.running);
  const composerForm = useRef<HTMLFormElement>(null);
  const menus = useComposerMenus({ transport, connectionKey: key, sessionId: id, draft, input, enabled: composerOpen && !session.archived,
    canCreate: Boolean(onNewSession), canReload: reloadable(session.harness), slashes: !letter, phone, run: runCommand,
    ...(!workflow && !onAnswer && { mention: (session: SessionMention) =>
      updateComposer(current => ({ ...current, mentions: addMention(current.mentions, session) })) }) });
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

  const editable = forkAllowed && !record && !unavailable && !session.archived;
  const forkable = editable && !workflow && Boolean(onFork);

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
  function removeLetter() {
    letterOut(letter);
    updateComposer(current => ({ ...current, letter: undefined, letterCount: undefined }));
    input.current?.focus({ preventScroll: true });
  }
  function removeMention(address: string) {
    updateComposer(current => ({ ...current, mentions: current.mentions?.filter(item => item.address !== address) }));
    input.current?.focus({ preventScroll: true });
  }

  return { transport, session, label, ticketInputs, members, id, key, cached, history, readFailure, live, arrivals, reply, activity,
    waitingSince, replying, tools, status, loading, paging, ready, pending, paused, setDetail, setGiven, shownStarted, startedSessions, onOpenSession, onActivity, backgroundAgents, openAgent,
    reveal, setReveal, locateCard, worktreeActions, setError, fileLinks, turnFailed, refreshing, scroll, phone, positionKey, runtimeModel,
    relayRefusal, relay, historyPull, historyPullUp, historyConnecting, retryHistory, streaming, speaking,
    messages, catalogModels, editable, forkable, fork, messageActions, canRetry, retry, restore, harness, working, turns, detailCard,
    shownDetail, messageLocks, started, handover, modelOut, nextModel, composer, updateComposer, onForgetFork, pickHarness, onManageConnections,
    readOnly, showLocation, unavailable, letter, letterCount, attachments, references, mentions, attaching, editing, sending, stopPending, stopOverdue,
    dialogs, tasks, error, usage, input, feedback, sessionOptions,
    noModels, permissions, queuedMessages, queuePanel, offline, canOperate, submit, dropQueued, retryQueued, cancelEdit,
    addAttachments, stop, canRefresh, refreshHistory, answer, state, needsConfirmation, summaryRefusal, summarize, forkPhase, showStop,
    known, stopping, stopDisabled, resume, resuming, resumeFailed, retrying, elsewhere, place, unstarted, switching, changing, nextHarness, composerOpen, composerForm, menus,
    draft, hasDraft, canSend, canDeliver, answering, onAnswer, sendKey, placeholder, inputRef,
    removeReference, removeMention, removeLetter, showThinking, landmark, record };
}
