// The host page's 调试 panel (polyforge#286 dev.31; README「调试快照」; shape in @polyforge/shared debug.ts):
// GET /api/workstation/debug[?stream=<the page's stream id>] answers what this host holds in memory now — its event
// streams, terminals, session hosts and what holds off maintenance — as states, counts and times. Built in one
// synchronous pass from read-only readers, field by field: no I/O, no pf, no supervisor, no session host made, no adapter
// asked and of a runtime only its in-memory options(), and nothing
// it reads changes (README lists each guarantee and debug-snapshot.test.ts checks them). A reader that throws leaves its
// part empty and the rest is answered; nothing is logged (a panel reads every 2 s). Reach: the host login only — a step
// or task agent's process has none.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { debugSessionRowsMax, debugSnapshotVersion } from '@polyforge/shared';
import type { DebugHolds, DebugSessionRow, DebugSnapshot } from '@polyforge/shared';
import { heartbeatMs, maxBufferedBytes, maxStreams } from './event-stream.ts';
import type { StreamsDebug } from './event-stream.ts';
import { HttpError, json } from './http.ts';
import { maxWorkspaceShells } from './workspace-shell.ts';

export const debugPath = '/api/workstation/debug';
const streamId = /^[a-f0-9-]{36}$/;

/** What the snapshot reads, each synchronously and without changing what it reads (station.ts wires them). */
export type DebugSources = {
  startedAt: number;
  /** A maintenance lease held or being taken, read without dropping an expired lease. */
  maintenance(): boolean;
  /** Each host-wide hold's current value (station.ts hostHolds). */
  holds(): DebugHolds;
  streams(token: string, self: string | undefined): StreamsDebug;
  terminals(): { running: number; detached: number };
  /** The session hosts already made (used since the service started); never one made for this. */
  sessions(): Iterable<DebugSessionRow>;
};

function attempt<T>(read: () => T, fallback: T): T {
  try { return read(); } catch { return fallback; }
}

const busyRow = (row: DebugSessionRow) => row.turn !== 'idle' || row.awaitingInput > 0;

/**
 * The snapshot for `token`'s page whose stream is `self`. Rows: the sessions `self` watches first, then those running or
 * asking, then by their last event, newest first; at most debugSessionRowsMax, the others counted.
 */
export function debugSnapshot(sources: DebugSources, token: string, self: string | undefined): DebugSnapshot {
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
      max: maxStreams, heartbeatMs, maxQueuedBytes: maxBufferedBytes,
      total: streams.total, others: streams.others, opened: streams.opened, refused: streams.refused, cut: streams.cut,
      mine: streams.mine.map(({ self: own, openedAt, lastWriteAt, watches, terminals: shells, queuedBytes }) =>
        ({ self: own, openedAt, lastWriteAt, watches, terminals: shells, queuedBytes })),
    },
    terminals: { running: terminals.running, detached: terminals.detached, max: maxWorkspaceShells },
    sessions: { rows: rows.slice(0, debugSessionRowsMax).map(debugRow), omitted: Math.max(0, rows.length - debugSessionRowsMax) },
  };
}

/** The holds again, field by field; a reader that threw reads as nothing held. */
function holdsOf(holds: DebugHolds | undefined): DebugHolds {
  const oldest = holds?.writes.oldest;
  return {
    writes: { count: holds?.writes.count ?? 0, oldest: oldest ? { route: oldest.route, since: oldest.since } : null },
    harnesses: holds?.harnesses ?? false, terminals: holds?.terminals ?? false, claudeAccount: holds?.claudeAccount ?? false,
    github: holds?.github ?? false, remote: holds?.remote ?? false, hostEnv: holds?.hostEnv ?? false,
    containers: holds?.containers ?? false, systemPackages: holds?.systemPackages ?? false, rebuild: holds?.rebuild ?? false,
  };
}

/** A row again, field by field: what a host's debug() gains later never rides along. */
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

/**
 * GET debugPath for a signed-in `token` (station.ts checked the login and the origin): only GET, and only an optional
 * `stream`, a stream id; `authorize` refuses a login that ended or a host that is closing. Answered as a read: no write
 * admission, so a maintenance lease does not hold it back.
 */
export function handleDebug(req: IncomingMessage, res: ServerResponse, url: URL, token: string, sources: DebugSources,
  authorize: (token: string) => void): void {
  if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
  const keys = [...url.searchParams.keys()];
  const self = url.searchParams.get('stream');
  if (keys.some(key => key !== 'stream') || keys.length > 1 || (self !== null && !streamId.test(self))) {
    throw new HttpError(400, 'The debug snapshot accepts only an optional stream identifier.');
  }
  authorize(token);
  json(res, 200, debugSnapshot(sources, token, self ?? undefined));
}
