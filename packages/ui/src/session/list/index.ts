// The session list's own state : the poll, a new session, the deletes with their
// confirmation, archiving and the fork attempts — over the shell's connection and panes, which it reaches only
// through the callbacks it is given.
import { useEffect, useRef, useState } from 'react';
import type { Dispatch } from 'react';
import type { Connection, Harness, HarnessPicks, Session, SessionList, SubagentWorktreeState, Transport } from '@polyforge/contract';
import { CommandOutcomeUnknown, errorText } from '@polyforge/contract';
import { call, hostBackground, invalidateSessionOptions, placeError } from '@polyforge/ui/kit/browser';
import { usePoll } from '@polyforge/ui/kit/browser';
import { toast, useConfirmAction } from '@polyforge/ui/kit/components';
import type { ForkAttempt } from '@polyforge/ui/session/pane';
import { forkUnknownText } from '@polyforge/ui/session/pane';
import { unread } from '../model/index.ts';
import { isSessionTab } from '../pane-layout.ts';
import type { Pane, PaneAction } from '../pane-layout.ts';

/** How often the sidebar reads the session list while the page is visible. */
const listPollMs = 5_000;

/** What the shell gives the list: its connection and panes, and how a change reaches them. */
export type SessionListInput = {
  transport: Transport;
  connection: Connection | undefined;
  /** The panes as this render holds them: a deleted session's tabs close in them. */
  panes: readonly Pane[];
  /** The sessions whose messages are seen as they arrive (the shell's panes and page). */
  inView: ReadonlySet<string>;
  /** The workstation root: a session created there is titled 新对话. */
  root: string;
  /** The panes' reducer: rows refresh and close-tab follow the list. */
  dispatchPanes: Dispatch<PaneAction>;
  /** Replaces the connection's list (a read, a rename, an archive, a delete). */
  patchConnection: (key: string, update: (current: Connection) => Connection) => void;
  /** The shell's own refresh (the jobs count and the workspaces included), after a fork or a new session. */
  refresh: (key: string, workspacesChanged?: boolean) => Promise<void>;
  /** The connection key as the shell holds it: a request that outlived its connection changes nothing. */
  currentConnectionKey: { current: string | undefined };
  /** A forked session opens in its pane (and the sidebar's search clears for it). */
  onForked: (row: Session, pane: number) => void;
  /** A session was created: the sidebar's search clears so the new session shows. */
  onCreated: () => void;
  /** A session was deleted for good: what the page holds of it goes too. */
  onErased: (id: string) => void;
};

/**
 * The session list's state: the 5 s poll and the reads the views ask for, a new session, the deletes with their
 * confirmation and kept worktrees, archiving and the fork attempts. The list itself stays in the shell's
 * connection (`connection.list`); every change writes back through `patchConnection`.
 */
export function useSessionList({ transport, connection, panes, inView, root, dispatchPanes, patchConnection,
  refresh, currentConnectionKey, onForked, onCreated, onErased }: SessionListInput) {
  const [created, setCreated] = useState<Session[]>([]);
  const createInFlight = useRef<symbol>(undefined);
  const [creating, setCreating] = useState(false);
  const [listError, setListError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [forkAttempts, setForkAttempts] = useState(() => new Map<string, ForkAttempt>());
  // A session the owner chose to delete for good — from its 「⋯」 menu, or a deleted workspace's read-only one from its
  // 「×」 — (its confirmation), and the 已归档 list in the sidebar.
  // 「删除会话」 asks first; a refusal stays in its dialog (ui/ConfirmAction.tsx).
  const erasure = useConfirmAction<Session>();
  const erasingSession = erasure.subject;
  const erasing = erasure.busy;
  // The worktrees its Pi sub-agents kept, listed in the confirmation, and whether they go with it.
  const [erasingWorktrees, setErasingWorktrees] = useState<{ id: string; rows: readonly SubagentWorktreeState[] }>();
  const [removeWorktrees, setRemoveWorktrees] = useState(false);
  // 「归档」 asks first when it stops something: `stops` names it, empty when the page does not know what the session holds.
  const archiving = useConfirmAction<{ row: Session; stops: string[]; timers: boolean }>();
  const request = useRef(0);

  /** A session list read of connection `key`: the sidebar, the rows not listed yet and the open tabs follow it. */
  function takeList(key: string, result: SessionList) {
    const byId = new Map(result.sessions.map(row => [row.id, row]));
    patchConnection(key, current => ({ ...current, list: result }));
    setCreated(current => current.filter(item => !byId.has(item.id)));
    dispatchPanes({ type: 'refresh', rows: byId });
  }

  // Like pi's running poll (2.5 s), the sidebar reads the session list every 5 s while the page is visible, and at
  // once when it shows again: a run another window started, its end and new messages show without a refresh. A session
  // shown on this page reads it at once when it starts or stops running or waiting for an answer (SessionView
  // onActivity), so a short reply's spinner shows too. A read that changed nothing changes nothing; a refresh started
  // meanwhile wins.
  const latestList = useRef<SessionList>(undefined);
  latestList.current = connection?.list;
  const takeListRef = useRef(takeList);
  takeListRef.current = takeList;
  async function readList(key: string, signal?: AbortSignal) {
    const revision = request.current;
    try {
      const result = await call(transport, 'list', { key });
      if (signal?.aborted || request.current !== revision || currentConnectionKey.current !== key) return;
      // The list reads again: a refresh's failure (the network, a host restarting) is cleared.
      setListError('');
      if (JSON.stringify(result) !== JSON.stringify(latestList.current)) takeListRef.current(key, result);
    } catch { /* the next read or a refresh tries again */ }
  }
  usePoll(async signal => {
    if (connection?.key) await readList(connection.key, signal);
  }, connection?.key ? listPollMs : undefined, [connection?.key, transport], false);

  /** The list part of the shell's refresh: the sidebar reads the sessions again; a refresh started meanwhile wins. */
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

  /** Changes one listed session in place (its name, its archive mark, how far it was seen); its open tabs follow. */
  function patchSession(key: string, id: string, change: Partial<Session>) {
    const update = (row: Session) => row.id === id ? { ...row, ...change } : row;
    patchConnection(key, current => ({ ...current, list: { ...current.list, sessions: current.list.sessions.map(update) } }));
    setCreated(current => current.map(update));
    const tab = panes.flatMap(pane => pane.tabs).find(row => row.id === id && isSessionTab(row));
    if (isSessionTab(tab) && !('seenAt' in change)) dispatchPanes({ type: 'refresh', rows: new Map([[id, update(tab)]]) });
  }

  // The messages of a session in view are seen: the host records how far (`seenAt`), so the green dot stays off on
  // every page of this login, and a later message in a session out of view turns it on.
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
      // A refused or lost write is tried again when a later list read still shows the row unread.
      void call(transport, 'markSessionSeen', { key, id: row.id, at }).catch(() => {
        if (seenSent.current.get(row.id) === at) seenSent.current.delete(row.id);
      });
    }
  }, [connection?.key, connection?.list, inViewKey]); // eslint-disable-line react-hooks/exhaustive-deps

  /** 重命名 in place: the name the host lists shows at once; a refusal stays under the field (inline.tsx). */
  async function renameSession(row: Session, name: string) {
    if (!connection) return;
    const key = connection.key;
    const title = await call(transport, 'renameSession', { key, id: row.id, name });
    if (currentConnectionKey.current === key) patchSession(key, row.id, { title });
  }

  /** 归档 (`archived`) or 恢复 a session; an open tab stays open, read only while archived. Throws what the host refuses. */
  async function setArchived(row: Session, archived: boolean) {
    if (!connection) return;
    const key = connection.key;
    try {
      await call(transport, 'archiveSession', { key, id: row.id, archived });
    } catch (error) {
      // Another host is shown by now: its page says nothing of this one's refusal.
      if (currentConnectionKey.current !== key) return;
      throw error;
    }
    if (currentConnectionKey.current === key) patchSession(key, row.id, { archived });
  }

  /** setArchived without a dialog to hold a refusal: a toast says it. */
  async function archiveSession(row: Session, archived: boolean) {
    try {
      await setArchived(row, archived);
    } catch (error) {
      toast(`${archived ? '归档' : '恢复'}会话失败：${errorText(error)}`, { tone: 'error' });
    }
  }

  /** 「归档」 of a listed session: the host stops what it runs, so it asks first unless the session is known to run nothing. */
  function askArchive(row: Session) {
    if (!connection) return;
    const { live, sessions } = hostBackground();
    if (!live) return archiving.ask({ row, stops: [], timers: true });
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
    if (stops.length) archiving.ask({ row, stops, timers: timers > 0 });
    else void archiveSession(row, true);
  }

  /** 公开给队友, or not: whether teammates find the session in their address book. */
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

  // The confirmation's worktrees: the Pi sub-agents the deleted session kept, listed while it asks.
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
  // Deleting a running session stops it first (the workstation does): its confirmation says so.
  const erasingRunning = Boolean(erasingSession && (connection?.list.running.includes(erasingSession.id) ||
    connection?.list.awaiting.includes(erasingSession.id)));

  /** Deletes a session for good after its confirmation: its tabs close and it leaves the lists. */
  async function eraseSession(row: Session) {
    if (!connection) return;
    const key = connection.key;
    try {
      await call(transport, 'deleteSessionWithHistory', { key, id: row.id, ...(removeWorktrees && keptWorktrees.length ? { removeWorktrees: true } : {}) });
    } catch (error) {
      // Another host is shown by now: its page says nothing of this one's refusal.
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

  /** 「新会话」 from a user message: a new session holding the history before it, opened in a new tab of the same pane. */
  async function forkFrom(session: Session, pane: number, entryId: string) {
    if (!connection) return;
    const key = connection.key;
    const source = session.id;
    if (forkAttempts.has(source)) return;
    recordFork(source, { phase: 'submitting', entryId });
    let row: Session;
    try {
      // A rejected IPC call can also lose a reply after the POST was sent.
      const reply = await transport.call('fork', { key, id: session.id, entryId }).catch(cause => {
        throw new CommandOutcomeUnknown(forkUnknownText, { cause });
      });
      if (!reply.ok) {
        if (reply.outcome === 'unknown') throw new CommandOutcomeUnknown(reply.error);
        throw new Error(reply.error);
      }
      row = reply.value;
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

  /**
   * Starts a session of `harness` in `cwd`. The workstation creates a session when asked (POST /api/agent/new), so its
   * first message can only go to that session's Harness. The next session can start once this one is placed; the list
   * is read again when `run`'s follow-up (which never throws) is done. `picks`: its model and Effort, set once it is
   * placed; a refusal leaves the session on the Harness's defaults.
   */
  async function startSession(cwd: string, harness: Harness, run: (row: Session, key: string) => void | Promise<void>, picks: HarnessPicks = {}) {
    if (!connection || createInFlight.current) return;
    const key = connection.key;
    const attempt = Symbol();
    createInFlight.current = attempt;
    setCreating(true);
    let followUp: void | Promise<void>;
    let row: Session;
    try {
      row = { ...await call(transport, 'create', { key, cwd, harness }), title: cwd === root ? '新对话' : '新会话' };
      if (currentConnectionKey.current !== key) return;
      setCreated(current => [row, ...current]);
      followUp = run(row, key);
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
        // The host changes one of them at a time.
        await call(transport, 'configureHarness', { key, id: row.id, change: { model: picks.model } });
        if (picks.effort) await call(transport, 'configureHarness', { key, id: row.id, change: { effort: picks.effort } });
      } catch (error) {
        if (currentConnectionKey.current === key) toast(`没能设置新会话的模型，可以在输入框下面自己选：${errorText(error)}`, { tone: 'error' });
      }
      // Its open pane reads the picks again.
      invalidateSessionOptions();
    }
    if (currentConnectionKey.current === key) void refresh(key);
  }

  /** Deletes a session nobody used. It leaves the lists at once; the next list read shows it again if it stayed. */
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

  /** Drops the list (a disconnect): its rows, the create under way, the reads' serial and the confirmation go. */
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
    archiving, askArchive, setArchived, archiveSession, publishSession, eraseSession, recordFork, forkFrom,
    startSession, deleteUnused, setListError, reset };
}
