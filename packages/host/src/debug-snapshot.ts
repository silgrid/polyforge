import { type Principal } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
// The page's 调试 panel. The snapshot must not change what it reads: one synchronous pass, no I/O, no pf, no session host
// made, no adapter asked (README「调试快照」 lists each guarantee). A reader that throws leaves its part empty; nothing is
// logged, because a panel reads every 2 s. Only the host login reaches it, which no step or task agent has.
import { debugSessionRowsMax, debugSnapshotVersion } from '@polyforge/contract';
import type { DebugStreams, DebugHolds, DebugSessionRow, DebugSnapshot } from '@polyforge/contract';

type DebugLimits = Pick<DebugStreams, 'max' | 'heartbeatMs' | 'maxQueuedBytes'> & { maxTerminals: number };
type StreamsDebug = Omit<DebugStreams, keyof DebugLimits> & { watched: string[] };
const streamId = /^[a-f0-9-]{36}$/;

/** Each is read synchronously and changes nothing. */
export type DebugSources = {
  startedAt: number;
  /** Read without dropping an expired lease. */
  maintenance(): boolean;
  holds(): DebugHolds;
  streams(token: string, self: string | undefined): StreamsDebug;
  terminals(): { running: number; detached: number };
  /** The session hosts already made; never one made for this. */
  sessions(): Iterable<DebugSessionRow>;
};

function attempt<T>(read: () => T, fallback: T): T {
  try { return read(); } catch { return fallback; }
}

const busyRow = (row: DebugSessionRow) => row.turn !== 'idle' || row.awaitingInput > 0;

/**
 * `self` is the page's own stream. Rows: the sessions it watches first, then those running or asking, then by their
 * last event, newest first; at most debugSessionRowsMax, the others counted.
 */
export function debugSnapshot(sources: DebugSources, token: string, self: string | undefined, limits: DebugLimits): DebugSnapshot {
  const streams = attempt(() => sources.streams(token, self), { total: 0, others: 0, opened: 0, refused: 0, cut: 0, mine: [], watched: [] });
  const terminals = attempt(() => sources.terminals(), { running: 0, detached: 0 });
  const holds = attempt(() => sources.holds(), undefined);
  const watched = new Set(streams.watched);
  const rows = attempt(() => [...sources.sessions()], []).sort((a, b) =>
    Number(watched.has(b.id)) - Number(watched.has(a.id)) || Number(busyRow(b)) - Number(busyRow(a)) ||
    (b.lastEvent?.at ?? -Infinity) - (a.lastEvent?.at ?? -Infinity));
  return {
    version: debugSnapshotVersion,
    now: Date.now(),
    service: { startedAt: sources.startedAt, maintenance: attempt(() => sources.maintenance(), false) },
    holds: holdsOf(holds),
    streams: {
      max: limits.max, heartbeatMs: limits.heartbeatMs, maxQueuedBytes: limits.maxQueuedBytes,
      total: streams.total, others: streams.others, opened: streams.opened, refused: streams.refused, cut: streams.cut,
      mine: streams.mine.map(({ self: own, openedAt, lastWriteAt, watches, terminals: shells, queuedBytes }) =>
        ({ self: own, openedAt, lastWriteAt, watches, terminals: shells, queuedBytes })),
    },
    terminals: { running: terminals.running, detached: terminals.detached, max: limits.maxTerminals },
    sessions: { rows: rows.slice(0, debugSessionRowsMax).map(debugRow), omitted: Math.max(0, rows.length - debugSessionRowsMax) },
  };
}

/** A reader that threw reads as nothing held. */
function holdsOf(holds: DebugHolds | undefined): DebugHolds {
  const oldest = holds?.writes.oldest;
  return {
    writes: { count: holds?.writes.count ?? 0, oldest: oldest ? { route: oldest.route, since: oldest.since } : null },
    harnesses: holds?.harnesses ?? false, terminals: holds?.terminals ?? false, accounts: holds?.accounts ?? false,
    github: holds?.github ?? false,
  };
}

/** Field by field: what a host's debug() gains later never comes along. */
function debugRow(row: DebugSessionRow): DebugSessionRow {
  const { busy, journal, lastEvent, lastExit } = row;
  return {
    id: row.id, harness: row.harness, kind: row.kind, runtime: row.runtime, runtimeSince: row.runtimeSince, starts: row.starts,
    turn: row.turn, turnSince: row.turnSince, abortRequested: row.abortRequested, queued: row.queued, tools: row.tools,
    awaitingInput: row.awaitingInput, background: row.background, watchers: row.watchers,
    busy: { dispatching: busy.dispatching, delivering: busy.delivering, controlling: busy.controlling, forking: busy.forking },
    runtimeBusy: row.runtimeBusy, locked: row.locked,
    journal: { head: journal.head, kept: journal.kept, bytes: journal.bytes },
    lastEvent: lastEvent && { type: lastEvent.type, at: lastEvent.at },
    lastExit: lastExit && { at: lastExit.at, killed: lastExit.killed },
  };
}

export function debug(_principal: Principal, { query, sources, token, limits }: {
  query: URLSearchParams; sources: DebugSources; token: string; limits: DebugLimits;
}, _signal: AbortSignal) {
  const keys = [...query.keys()];
  const self = query.get('stream');
  if (keys.some(key => key !== 'stream') || keys.length > 1 || (self !== null && !streamId.test(self))) {
    throw new PfError('HTTP-400', 'The debug snapshot accepts only an optional stream identifier.');
  }
  return debugSnapshot(sources, token, self ?? undefined, limits);
}
