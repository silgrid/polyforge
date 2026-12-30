import { useEffect, useRef, useState } from 'react';
import type { Dispatch } from 'react';
import type { Connection, Harness, HarnessPicks, Session, SessionList, SessionStart, SubagentWorktreeState, Transport } from '@polyforge/contract';
import { CommandOutcomeUnknown, errorText, randomUuid } from '@polyforge/contract';
import { call, hostBackground, hostJson, placeError } from '@polyforge/ui/kit/browser';
import { invalidateSessionOptions } from '../../models/useSessionOptions.ts';
import { usePoll } from '@polyforge/ui/kit/browser';
import { toast, useConfirmAction } from '@polyforge/ui/kit/components';
import type { ForkAttempt, HandoverChange } from '@polyforge/ui/session/pane';
import { unread } from '../model/index.ts';
import { isSessionTab } from '../pane-layout.ts';
import { reloadSession } from '../session-reload.ts';
import type { Pane, PaneAction } from '../pane-layout.ts';

const listPollMs = 5_000;

/** The session that took over last. */
export function heirOf(sessions: readonly Session[], id: string): string {
  const next = sessions.find(row => row.id === id)?.handedTo;
  return next ? heirOf(sessions, next) : id;
}

export type SessionListInput = {
  transport: Transport;
  connection: Connection | undefined;
  panes: readonly Pane[];
  inView: ReadonlySet<string>;
  root: string;
  dispatchPanes: Dispatch<PaneAction>;
  patchConnection: (key: string, update: (current: Connection) => Connection) => void;
  refresh: (key: string, workspacesChanged?: boolean) => Promise<void>;
  currentConnectionKey: { current: string | undefined };
  onForked: (row: Session, pane: number) => void;
  onTakenOver: (from: string, to: string) => void;
  onCreated: () => void;
  onErased: (id: string) => void;
};

export function useSessionList({ transport, connection, panes, inView, root, dispatchPanes, patchConnection,
  refresh, currentConnectionKey, onForked, onTakenOver, onCreated, onErased }: SessionListInput) {
  const [created, setCreated] = useState<Session[]>([]);
  const createInFlight = useRef<symbol>(undefined);
  const [creating, setCreating] = useState(false);
  const [listError, setListError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [forkAttempts, setForkAttempts] = useState(() => new Map<string, ForkAttempt>());
  const erasure = useConfirmAction<Session>();
  const erasingSession = erasure.subject;
  const erasing = erasure.busy;
  const [erasingWorktrees, setErasingWorktrees] = useState<{ id: string; rows: readonly SubagentWorktreeState[] }>();
  const [removeWorktrees, setRemoveWorktrees] = useState(false);
  const archiving = useConfirmAction<{ row: Session; stops: string[]; timers: boolean; started: number }>();
  const request = useRef(0);

  function takeList(key: string, result: SessionList) {
    const byId = new Map(result.sessions.map(row => [row.id, row]));
    patchConnection(key, current => ({ ...current, list: result }));
    setCreated(current => current.filter(item => !byId.has(item.id)));
    for (const { id: pane, tabs } of panes) for (const tab of tabs) {
      const next = isSessionTab(tab) && !tab.handedTo && byId.get(tab.id)?.handedTo ? byId.get(heirOf(result.sessions, tab.id)) : undefined;
      if (!next) continue;
      onTakenOver(tab.id, next.id);
      dispatchPanes({ type: 'replace', id: tab.id, row: next, pane });
    }
    dispatchPanes({ type: 'refresh', rows: byId });
  }

  const latestList = useRef<SessionList>(undefined);
  latestList.current = connection?.list;
  const takeListRef = useRef(takeList);
  takeListRef.current = takeList;
  async function readList(key: string, signal?: AbortSignal) {
    const revision = request.current;
    try {
      const result = await call(transport, 'list', { key });
      if (signal?.aborted || request.current !== revision || currentConnectionKey.current !== key) return;
      setListError('');
      if (JSON.stringify(result) !== JSON.stringify(latestList.current)) takeListRef.current(key, result);
      return result;
    } catch {}
  }
  usePoll(async signal => {
    if (connection?.key) await readList(connection.key, signal);
  }, connection?.key ? listPollMs : undefined, [connection?.key, transport], false);

  async function refreshList(key: string) {
    const revision = ++request.current;
    setRefreshing(true);
    setListError('');
    try {
      const result = await call(transport, 'list', { key });
      if (request.current !== revision) return;
      takeList(key, result);
    } catch (error) { if (request.current === revision) setListError(placeError(error)); }
    finally { if (request.current === revision) setRefreshing(false); }
  }

  function patchSession(key: string, id: string, change: Partial<Session>) {
    const update = (row: Session) => row.id === id ? { ...row, ...change } : row;
    patchConnection(key, current => ({ ...current, list: { ...current.list, sessions: current.list.sessions.map(update) } }));
    setCreated(current => current.map(update));
    const tab = panes.flatMap(pane => pane.tabs).find(row => row.id === id && isSessionTab(row));
    if (isSessionTab(tab) && !('seenAt' in change)) dispatchPanes({ type: 'refresh', rows: new Map([[id, update(tab)]]) });
  }

  const seenSent = useRef(new Map<string, number>());
  const inViewKey = [...inView].join(' ');
  useEffect(() => {
    if (!connection) return;
    const { key } = connection;
    for (const row of connection.list.sessions) {
      if (!inView.has(row.id) || !unread(row)) continue;
      const at = row.lastMessageAt!;
      if ((seenSent.current.get(row.id) ?? 0) >= at) continue;
      seenSent.current.set(row.id, at);
      patchSession(key, row.id, { seenAt: at });
      void call(transport, 'markSessionSeen', { key, id: row.id, at }).catch(() => {
        if (seenSent.current.get(row.id) === at) seenSent.current.delete(row.id);
      });
    }
  }, [connection?.key, connection?.list, inViewKey]);

  async function renameSession(row: Session, name: string) {
    if (!connection) return;
    const key = connection.key;
    const title = await call(transport, 'renameSession', { key, id: row.id, name });
    if (currentConnectionKey.current === key) patchSession(key, row.id, { title, blank: undefined });
  }

  const startedFrom = (row: Session, { list }: Connection) => list.sessions.filter(item => item.startedBy === row.id && !item.archived);

  async function setArchived(row: Session, archived: boolean) {
    if (!connection) return;
    const key = connection.key;
    try {
      await call(transport, 'archiveSession', { key, id: row.id, archived });
    } catch (error) {
      if (currentConnectionKey.current !== key) return;
      const list = archived ? await readList(key) : undefined;
      if (!list?.sessions.some(item => item.id === row.id && item.archived)) throw error;
      toast(errorText(error), { tone: 'error' });
      return;
    }
    if (currentConnectionKey.current !== key) return;
    for (const { id } of [row, ...archived ? startedFrom(row, connection) : []]) patchSession(key, id, { archived, ...(archived ? { onDuty: undefined } : { handedTo: undefined }) });
  }

  async function archiveSession(row: Session, archived: boolean) {
    try {
      await setArchived(row, archived);
    } catch (error) {
      toast(`${archived ? '归档' : '恢复'}会话失败：${errorText(error)}`, { tone: 'error' });
    }
  }

  function askArchive(row: Session) {
    if (!connection) return;
    const { live, sessions } = hostBackground();
    const started = startedFrom(row, connection);
    if (!live) return archiving.ask({ row, stops: [], timers: true, started: started.length });
    const awaiting = connection.list.awaiting.includes(row.id);
    const tasks = sessions.get(row.id) ?? [];
    const agents = tasks.filter(task => task.kind === 'agent').length;
    const timers = tasks.filter(task => task.kind === 'cron').length;
    const others = tasks.length - agents - timers;
    const stops = [
      (awaiting || connection.list.running.includes(row.id)) && '正在跑的这一轮',
      awaiting && '待答的提问',
      agents > 0 && `${agents} 个子 Agent`,
      others > 0 && `${others} 个后台任务`,
      timers > 0 && `${timers} 个定时任务`,
    ].filter(item => item !== false);
    const atWork = ({ id }: Session) => connection.list.awaiting.includes(id) || connection.list.running.includes(id) || sessions.has(id);
    if (stops.length || started.some(atWork)) archiving.ask({ row, stops, timers: timers > 0, started: started.length });
    else void archiveSession(row, true);
  }

  function reload(row: Session) {
    if (connection) void reloadSession(transport, connection.key, row.id);
  }

  async function publishSession(row: Session, shared: boolean) {
    if (!connection) return;
    const key = connection.key;
    try {
      await call(transport, 'publishSession', { key, id: row.id, public: shared });
      if (currentConnectionKey.current === key) patchSession(key, row.id, { public: shared });
    } catch (error) {
      if (currentConnectionKey.current === key) toast(`${shared ? '公开' : '取消公开'}会话失败：${errorText(error)}`, { tone: 'error' });
    }
  }

  async function pinSession(row: Session, pinned: boolean) {
    if (!connection) return;
    const key = connection.key;
    try {
      await call(transport, 'pinSession', { key, id: row.id, pinned });
      await readList(key);
    } catch (error) {
      if (currentConnectionKey.current === key) toast(`${pinned ? '固定' : '取消固定'}会话失败：${errorText(error)}`, { tone: 'error' });
    }
  }

  const erasingKey = erasingSession && erasingSession.harness === 'pi' && connection ? connection.key : undefined;
  useEffect(() => {
    setRemoveWorktrees(false);
    if (!erasingSession || !erasingKey) return;
    let live = true;
    const { id } = erasingSession;
    call(transport, 'sessionWorktrees', { key: erasingKey, id }).then(rows => { if (live) setErasingWorktrees({ id, rows }); }, () => undefined);
    return () => { live = false; };
  }, [erasingSession, erasingKey, transport]);
  const keptWorktrees = erasingSession && erasingWorktrees?.id === erasingSession.id ? erasingWorktrees.rows : [];
  const erasingRunning = Boolean(erasingSession && (connection?.list.running.includes(erasingSession.id) ||
    connection?.list.awaiting.includes(erasingSession.id)));

  async function eraseSession(row: Session) {
    if (!connection) return;
    const key = connection.key;
    try {
      await call(transport, 'deleteSessionWithHistory', { key, id: row.id, ...(removeWorktrees && keptWorktrees.length ? { removeWorktrees: true } : {}) });
    } catch (error) {
      if (currentConnectionKey.current !== key) return;
      throw error;
    }
    if (currentConnectionKey.current !== key) return;
    for (const pane of panes) if (pane.tabs.some(tab => tab.id === row.id)) dispatchPanes({ type: 'close-tab', pane: pane.id, id: row.id });
    onErased(row.id);
    setCreated(current => current.filter(item => item.id !== row.id));
    patchConnection(key, current =>
      ({ ...current, list: { ...current.list, sessions: current.list.sessions.filter(item => item.id !== row.id) } }));
  }

  function recordFork(source: string, attempt?: ForkAttempt) {
    setForkAttempts(current => {
      const next = new Map(current);
      if (attempt) next.set(source, attempt);
      else next.delete(source);
      return next;
    });
  }

  async function forkFrom(session: Session, pane: number, entryId: string) {
    if (!connection) return;
    const key = connection.key;
    const source = session.id;
    if (forkAttempts.has(source)) return;
    recordFork(source, { phase: 'submitting', entryId });
    let row: Session;
    try {
      row = await call(transport, 'fork', { key, id: session.id, entryId });
    } catch (error) {
      if (error instanceof CommandOutcomeUnknown) {
        recordFork(source, { phase: 'unknown', entryId });
        return;
      }
      recordFork(source);
      throw error;
    }
    recordFork(source);
    if (currentConnectionKey.current !== key) return;
    setCreated(current => [row, ...current.filter(item => item.id !== row.id)]);
    onForked(row, pane);
    void refresh(key);
  }

  async function handOver(session: Session, change: HandoverChange) {
    if (!connection) return;
    try { await hostJson(`/api/agent/${encodeURIComponent(session.id)}`, { method: 'POST', body: change, requestId: randomUuid(), timeoutMs: 125_000 }); }
    finally { await readList(connection.key); }
  }

  async function startSession(cwd: string, start: SessionStart, run: (row: Session, key: string, existing?: boolean) => void | Promise<void>, picks: HarnessPicks = {},
    replaces?: string) {
    if (!connection || createInFlight.current) return;
    const key = connection.key;
    const attempt = Symbol();
    createInFlight.current = attempt;
    setCreating(true);
    let followUp: void | Promise<void>;
    let row: Session;
    try {
      const { existing, ...made } = await call(transport, 'create', { key, cwd, ...start, ...(replaces && { replaces }) });
      row = { ...made, title: made.agent?.name ?? (cwd === root ? '新对话' : '新会话') };
      if (currentConnectionKey.current !== key) return;
      setCreated(current => [row, ...current.filter(item => item.id !== row.id)]);
      followUp = run(row, key, existing);
      onCreated();
    } catch (error) {
      if (currentConnectionKey.current === key) toast(`新建会话失败：${errorText(error)}`, { tone: 'error' });
      return;
    } finally {
      if (createInFlight.current === attempt) {
        createInFlight.current = undefined;
        setCreating(false);
      }
    }
    await followUp;
    if (picks.model) {
      try {
        await call(transport, 'configureHarness', { key, id: row.id, change: { model: picks.model } });
        if (picks.effort) await call(transport, 'configureHarness', { key, id: row.id, change: { effort: picks.effort } });
      } catch (error) {
        if (currentConnectionKey.current === key) toast(`没能设置新会话的模型，可以在输入框下面自己选：${errorText(error)}`, { tone: 'error' });
      }
      invalidateSessionOptions();
    }
    if (currentConnectionKey.current === key) void refresh(key);
  }

  async function deleteUnused(key: string, session: Session) {
    setCreated(current => current.filter(item => item.id !== session.id));
    patchConnection(key, current =>
      ({ ...current, list: { ...current.list, sessions: current.list.sessions.filter(item => item.id !== session.id) } }));
    try {
      await call(transport, 'deleteSession', { key, id: session.id });
    } catch (error) {
      if (currentConnectionKey.current === key) toast(`空会话删除失败：${errorText(error)}`);
    }
  }

  function reset() {
    ++request.current;
    setCreated([]);
    createInFlight.current = undefined;
    setCreating(false);
    setListError('');
    setRefreshing(false);
    setErasingWorktrees(undefined);
    setRemoveWorktrees(false);
    erasure.cancel();
    archiving.cancel();
  }

  return { created, creating, listError, refreshing, forkAttempts, erasure, erasingSession, erasing, erasingRunning,
    keptWorktrees, removeWorktrees, setRemoveWorktrees, readList, refreshList, takeList, patchSession, renameSession,
    archiving, askArchive, setArchived, archiveSession, publishSession, pinSession, reload, eraseSession, recordFork, forkFrom, handOver,
    startSession, deleteUnused, setListError, reset };
}
