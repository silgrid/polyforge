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
// The first read of a session shown from nothing holds fewer rows, so it shows sooner; the earlier ones follow as the
// thread scrolls up, and later reads hold the host's default.
const firstPage = 20;

/** The turn in progress shows live messages and calls interleaved as they happened: `last` numbers both. */
export type Arrivals = { last: number; of: WeakMap<Message, number> };

/**
 * The read is the truth for what came before it started (`arrived` at or before `seen`): a message it leaves out lies
 * before its tail, and kept it would show after the whole history. Of those that came since, it drops the ones it
 * holds, by the row the host recorded each under (host.ts stamp).
 */
function remainingMessages(history: Pick<History, 'entryIds'>, live: Message[], arrived: WeakMap<Message, number>, seen: number) {
  const held = new Set(history.entryIds);
  const left = live.filter(message => (arrived.get(message) ?? Number.MAX_SAFE_INTEGER) > seen
    && (message.entryId === undefined || !held.has(message.entryId)));
  return left.length === live.length ? live : left;
}

/** What the thread holds: the rows read from the host, and those heard live since. */
export function createHistory(scope: Scope, { cached, arrivals, toolRuns, running, clearReply, onRead, onFailure, keepPlace }: {
  cached?: History; arrivals: RefObject<Arrivals>; toolRuns: RefObject<ToolRuns>;
  running: () => boolean;
  clearReply: () => void;
  onRead: (value: History) => void;
  onFailure: (failure: unknown, recovering: boolean) => void;
  /** Called before earlier rows join. */
  keepPlace: () => void;
}) {
  const { transport, address, view } = scope;
  let reads = 0;
  let held = cached ?? emptyHistory;
  // A remembered history may hold earlier pages, which a read of the latest rows keeps.
  let paged = Boolean(cached);
  let shown = Boolean(cached);
  const heardRows = new HeardRows();
  let pagePending: Promise<void> | undefined;
  let stale = false;
  let opening = true;
  // What streamed before an outage is out of date, but stays on screen until something replaces it in the same
  // render: the reply's live snapshot, or a history read once the turn has ended. Clearing it first would leave the
  // thread without the reply until the read came back.
  let staleStream = false;
  // The number of the last read when a new watch connected; undefined once a snapshot came. The host replays the reply
  // being written in the same answer as `connected`, so a later read that finds no `snapshot` came means none is
  // being written: the stale one goes with that read.
  let replayRead: number | undefined;

  /** `recovering`: read to recover a lost connection. */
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
      // They do not render again (history-reuse.ts).
      held = reuseHistory(held, loaded);
      view.setHistory(held);
      if (staleStream && (!running() || (replayRead !== undefined && revision > replayRead))) {
        staleStream = false;
        replayRead = undefined;
        clearReply();
      }
      // A refreshed page would not show the live calls of earlier turns the read does not hold.
      view.dispatchTools({ type: 'history', keys: new Set(held.tools.map(tool => tool.key)), before: seen });
      // The history may hold messages that never came over the stream.
      view.setLive(messages => remainingMessages(held, messages, arrivals.current.of, seen));
      onRead(value);
      return true;
    } catch (failure) {
      if (reads !== revision) return false;
      opening = false;
      if (!recovering && connectionLost(failure)) stale = true;
      // With nothing shown the failure takes the thread's place, with its retry.
      if (!shown) {
        if (!scope.closed) view.setReadFailure(connectionLost(failure) ? '' : errorText(failure));
        if (recovering) onFailure(failure, recovering);
      } else onFailure(failure, recovering);
      return false;
    } finally { if (!scope.closed && reads === revision) view.setLoading(false); }
  }

  /** Back to row `from`, else one page. */
  async function older(from?: string): Promise<OlderPage> {
    // Back to a turn: after the page on its way, which may hold it.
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
      // They may have been read again meanwhile, and start earlier or later than when this page was asked for.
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
    // A read that ran ahead of the stream holds it already.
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

  /** 「从此处编辑」 shows the session as it continues. The answer puts the replaced messages back. */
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
      // Messages of the last turn not yet in that view come back with the workstation's history.
      void read();
    };
  }

  return {
    read, older, add, tool, editFrom,
    /** A watch connected. Unless `resumed`, rows may be missing before the next one heard. */
    connected(resumed: boolean) {
      if (!resumed) heardRows.lose();
      replayRead = resumed ? undefined : reads;
    },
    /** The watch is gone: whatever a read finds says nothing of the reply. */
    lost() { replayRead = undefined; },
    /** What streamed may have ended or gone on unseen. */
    outdated() { staleStream = true; },
    /** What streamed was replaced; `replayed`: by the host's snapshot of the reply being written. */
    written(replayed = false) {
      staleStream = false;
      if (replayed) replayRead = undefined;
    },
    /**
     * No read has ended yet. The status read beside the first one shows the composer's model and permission at once, but
     * leaves the watch and the queue to its end: a queued message goes only once a history says whether it went.
     */
    get opening() { return opening; },
    /** The last read met a lost connection: it goes again once that is back. */
    get stale() { return stale; },
  };
}
