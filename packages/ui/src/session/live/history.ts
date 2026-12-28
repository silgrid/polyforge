import type { RefObject } from 'react';
import { errorText } from '@polyforge/contract';
import type { History, Message, ToolEvent } from '@polyforge/contract';
import { connectionLost } from '../../kit/host-login.ts';
import { call } from '../../kit/transport.ts';
import { reuseHistory } from '../history-reuse.ts';
import { HeardRows, historyBefore, joinEarlier, keepLoadedHistory, keepWake } from '../session-history.ts';
import type { HeardRow } from '../session-history.ts';
import type { ToolRuns } from '../tool-runs.ts';
import type { OlderPage } from '../useThreadScroll.ts';
import type { Scope } from './view.ts';

export const emptyHistory: History = { messages: [], tools: [], entryIds: [], hasMore: false };
const firstPage = 20;

export type Arrivals = { last: number; of: WeakMap<Message, number> };

/** A message the read leaves out lies before its tail; kept, it would show after the whole history. */
function remainingMessages(history: Pick<History, 'entryIds'>, live: Message[], arrived: WeakMap<Message, number>, seen: number) {
  const held = new Set(history.entryIds);
  const left = live.filter(message => (arrived.get(message) ?? Number.MAX_SAFE_INTEGER) > seen
    && (message.entryId === undefined || !held.has(message.entryId)));
  return left.length === live.length ? live : left;
}

export function createHistory(scope: Scope, { cached, arrivals, toolRuns, running, clearReply, onRead, onFailure, keepPlace }: {
  cached?: History; arrivals: RefObject<Arrivals>; toolRuns: RefObject<ToolRuns>;
  running: () => boolean;
  clearReply: () => void;
  onRead: (value: History) => void;
  onFailure: (failure: unknown, recovering: boolean) => void;
  keepPlace: () => void;
}) {
  const { transport, address, view } = scope;
  let reads = 0;
  let held = cached ?? emptyHistory;
  let paged = Boolean(cached);
  let shown = Boolean(cached);
  const heardRows = new HeardRows();
  let pagePending: Promise<void> | undefined;
  let stale = false;
  let opening = true;
  // Not cleared on an outage: the thread would stand without the reply until the read came back.
  let staleStream = false;
  // `connected` and the reply being written come in one answer: no `snapshot` by the next read means none is written.
  let replayRead: number | undefined;

  async function read(recovering = false) {
    const revision = ++reads;
    const seen = arrivals.current.last;
    const heardRead = heardRows.read();
    try {
      const value = await call(transport, 'history', shown ? address : { ...address, tail: firstPage });
      if (scope.closed || reads !== revision) return false;
      opening = false;
      stale = false;
      shown = true;
      view.setReadFailure(undefined);
      const runs = new Map([...toolRuns.current.previous, ...toolRuns.current.current.values()].map(run => [run.key, run]));
      const woken = keepWake(held, heardRows.following.flatMap((row): HeardRow[] => {
        if (typeof row !== 'string') return [{ message: row }];
        const run = runs.get(row);
        return run ? [{ tool: { ...run, status: run.status === 'running' ? 'unknown' as const : run.status } }] : [];
      }), value, paged);
      const loaded = woken === value && paged ? keepLoadedHistory(held, value) : woken;
      if (loaded === value) paged = false;
      heardRead(loaded);
      held = reuseHistory(held, loaded);
      view.setHistory(held);
      if (staleStream && (!running() || (replayRead !== undefined && revision > replayRead))) {
        staleStream = false;
        replayRead = undefined;
        clearReply();
      }
      view.dispatchTools({ type: 'history', keys: new Set(held.tools.map(tool => tool.key)), before: seen });
      view.setLive(messages => remainingMessages(held, messages, arrivals.current.of, seen));
      onRead(value);
      return true;
    } catch (failure) {
      if (reads !== revision) return false;
      opening = false;
      if (!recovering && connectionLost(failure)) stale = true;
      if (!shown) {
        if (!scope.closed) view.setReadFailure(connectionLost(failure) ? '' : errorText(failure));
        if (recovering) onFailure(failure, recovering);
      } else onFailure(failure, recovering);
      return false;
    } finally { if (!scope.closed && reads === revision) view.setLoading(false); }
  }

  async function older(from?: string): Promise<OlderPage> {
    while (from && pagePending) await pagePending;
    if (from && held.entryIds.includes(from)) return { joined: true };
    const before = held.before;
    if (scope.closed || pagePending || !held.hasMore || !before) return { joined: false };
    const { promise, resolve } = Promise.withResolvers<void>();
    pagePending = promise;
    view.setPaging(true);
    view.setError('');
    try {
      const page = await call(transport, 'history', { ...address, before, ...(from && { from }) });
      if (scope.closed) return { joined: false };
      const joined = joinEarlier(page, held, before);
      if (!joined) return { joined: false };
      keepPlace();
      paged = true;
      held = joined;
      view.setHistory(held);
      return { joined: true, refused: false };
    } catch (failure) {
      onFailure(failure, false);
      return { joined: false, refused: !connectionLost(failure) };
    } finally {
      pagePending = undefined;
      resolve();
      if (!scope.closed) view.setPaging(false);
    }
  }

  function add(message: Message) {
    if (message.entryId !== undefined && held.entryIds.includes(message.entryId)) return;
    arrivals.current.of.set(message, ++arrivals.current.last);
    if (message.entryId !== undefined) heardRows.add({ ...message, entryId: message.entryId });
    view.setLive(messages => [...messages, message]);
  }

  function tool(event: ToolEvent) {
    const seq = ++arrivals.current.last;
    if (event.phase === 'start' && event.toolKey !== undefined) heardRows.add(event.toolKey);
    view.dispatchTools(event.phase === 'start' ? { ...event, seenAt: Date.now(), seq } : { ...event, seq });
  }

  function editFrom(entryId: string) {
    const before = held;
    ++reads;
    held = historyBefore(held, entryId);
    heardRows.lose();
    view.setHistory(held);
    view.setLive([]);
    return () => {
      held = before;
      view.setHistory(before);
      void read();
    };
  }

  return {
    read, older, add, tool, editFrom,
    connected(resumed: boolean) {
      if (!resumed) heardRows.lose();
      replayRead = resumed ? undefined : reads;
    },
    lost() { replayRead = undefined; },
    outdated() { staleStream = true; },
    written(replayed = false) {
      staleStream = false;
      if (replayed) replayRead = undefined;
    },
    get opening() { return opening; },
    get stale() { return stale; },
  };
}
