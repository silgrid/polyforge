import { harnessLabel, isRunID, RunsScope, type Harness, type TicketWork, type WorkReply } from '@polyforge/contract';
import { sessionDispatches, type StoredLetter } from '@polyforge/messaging/host';
import {
  failureReasonOf, readSessionSnapshot,
  type LiveRunState, type SessionChain, type SessionSnapshot, type SessionStore,
} from '@polyforge/session/host';
import { describeRun, type LedgerEntry, type Run, type RunProgress, type WorkflowLedgerSource } from '@polyforge/workflow/host';
import type { SessionClaims } from '@polyforge/workitem';
import { readTicketSessions, type TicketSessionRow } from './ticket-sessions.ts';

export type TicketHubSource = {
  guard: WorkflowLedgerSource;
  manual?: Pick<SessionClaims, 'list'>;
};

export type DashboardWorkSource = {
  state: string;
  store: Pick<SessionStore, 'sessions'>;
  hubs: ReadonlyMap<string, TicketHubSource>;
  letters(): readonly StoredLetter[];
  liveState(id: string): LiveRunState | undefined;
  agentName?(id: string): string | undefined;
  now?: () => number;
};

export type WorkQuery = { from?: number; to?: number };

type Attached = { session: string; at: number; step?: string; live: boolean; starts: number };

type TicketEntry = {
  hub: string;
  wi: string;
  rows: TicketSessionRow[];
  run?: Run;
  guard?: WorkflowLedgerSource;
  held: boolean;
};

export function sessionTitle(chain: SessionChain | undefined, fallback?: string): string {
  const tail = chain?.tail;
  if (!tail) return fallback ?? '已删的会话';
  return tail.title ?? tail.firstMessage ?? tail.agent?.name ?? '新会话';
}

export function sessionHarness(chain: SessionChain | undefined): Harness | undefined {
  return chain?.tail?.harness ?? chain?.head?.harness ?? chain?.turns.at(-1)?.harness;
}

export function sessionAgentName(source: DashboardWorkSource, chain: SessionChain | undefined, step?: string): string {
  const own = chain?.tail?.agent ?? chain?.head?.agent;
  if (own) return own.name;
  if (step) return step;
  const agentId = chain?.turns.findLast(turn => turn.agent)?.agent;
  if (agentId) return source.agentName?.(agentId) ?? agentId;
  const tail = chain?.tail;
  if (tail) return tail.title ?? tail.firstMessage ?? `临时开的 ${harnessLabel(tail.harness)}`;
  return '已删的会话';
}

export function describeTicketRun(
  guard: WorkflowLedgerSource | undefined,
  run: Run | undefined,
  snapshot: SessionSnapshot,
): { ledger: readonly LedgerEntry[]; progress?: RunProgress } {
  if (!guard || !run) return { ledger: [] };
  const ledger = guard.ledger(run.wi);
  const progress = describeRun(run, ledger, {
    heir: snapshot.chains.tailOf,
    reasonOf: id => failureReasonOf(snapshot.records, id, snapshot.chains),
  });
  return { ledger, progress };
}

function collectAttached(
  rows: readonly TicketSessionRow[],
  progress: RunProgress | undefined,
  source: DashboardWorkSource,
  snapshot: SessionSnapshot,
): { main?: TicketWork['main']; attached: Attached[] } {
  const { chains } = snapshot;
  const byId = new Map<string, Attached>();
  for (const ref of progress?.sessions ?? []) {
    byId.set(ref.session, {
      session: ref.session,
      at: ref.at,
      step: ref.step,
      live: Boolean(ref.live || source.liveState(ref.session)),
      starts: 0,
    });
  }

  let mainRow: TicketSessionRow | undefined;
  for (const row of rows) {
    if (row.how === 'claim' || row.how === 'submit') {
      if (!mainRow || row.at >= mainRow.at) mainRow = row;
      continue;
    }
    const tailId = chains.tailOf(row.session);
    const prev = byId.get(tailId);
    const live = Boolean(prev?.live || source.liveState(tailId));
    if (!prev) {
      byId.set(tailId, { session: tailId, at: row.at, live, starts: 1 });
    } else {
      prev.at = Math.min(prev.at, row.at);
      prev.live = live;
      prev.starts++;
    }
  }

  const mainId = mainRow ? chains.tailOf(mainRow.session) : undefined;
  const main = mainId ? { session: mainId, title: sessionTitle(chains.byTail.get(mainId)) } : undefined;
  return { main, attached: [...byId.values()].sort((a, b) => a.at - b.at) };
}

function buildTicketWork(
  entry: TicketEntry,
  progress: RunProgress | undefined,
  source: DashboardWorkSource,
  snapshot: SessionSnapshot,
  dispatches: ReadonlyMap<string, number>,
  now: number,
): { item: TicketWork; open: boolean } {
  const { chains } = snapshot;
  const { main, attached } = collectAttached(entry.rows, progress, source, snapshot);
  let rounds = progress?.rounds ?? 0;
  let moved = progress?.moved;
  let anyLive = false;
  const touch = (ts: number) => {
    moved = moved === undefined ? ts : Math.max(moved, ts);
  };
  for (const row of entry.rows) touch(row.at);

  const sessions: TicketWork['sessions'] = [];
  for (const ref of attached) {
    if (ref.starts > 0) rounds = Math.max(rounds, ref.starts, dispatches.get(ref.session) ?? 0);
    const chain = chains.byTail.get(ref.session);
    const lastTurn = chain?.turns.at(-1);
    if (lastTurn) touch(lastTurn.end ?? lastTurn.at);
    if (ref.live) {
      anyLive = true;
      touch(now);
    }
    const harness = sessionHarness(chain);
    if (!harness) continue;
    sessions.push({
      session: ref.session,
      name: sessionAgentName(source, chain, ref.step),
      harness,
      at: ref.at,
      ...(ref.step ? { step: ref.step } : {}),
      ...(ref.live ? { live: true as const } : {}),
    });
  }

  const open = (progress !== undefined && progress.end === undefined) || entry.held || anyLive;
  return {
    open,
    item: {
      hub: entry.hub,
      wi: entry.wi,
      ...(main ? { main } : {}),
      ...(progress ? { steps: progress.steps.map(step => ({ name: step.name, state: step.state })) } : {}),
      ...(progress?.wait ? { wait: progress.wait } : {}),
      ...(moved !== undefined ? { moved } : {}),
      rounds,
      returned: progress?.returned ?? 0,
      sessions,
    },
  };
}

export function dashboardWork(
  source: DashboardWorkSource,
  query: WorkQuery = {},
  snapshot = readSessionSnapshot(source.state, source.store),
): WorkReply {
  const now = source.now?.() ?? Date.now();
  const ticketRows = readTicketSessions(source.state).filter(row => row.hub !== RunsScope.hub && !isRunID(row.wi));
  const since = ticketRows.length > 0 ? Math.min(...ticketRows.map(row => row.at)) : now;

  const entries = new Map<string, TicketEntry>();
  const ensure = (hub: string, wi: string): TicketEntry => {
    const key = `${hub}\0${wi}`;
    let entry = entries.get(key);
    if (!entry) {
      entry = { hub, wi, rows: [], held: false };
      entries.set(key, entry);
    }
    return entry;
  };

  for (const row of ticketRows) ensure(row.hub, row.wi).rows.push(row);
  for (const [hub, hubSource] of source.hubs) {
    if (hub === RunsScope.hub) continue;
    for (const run of hubSource.guard.list()) {
      if (isRunID(run.wi)) continue;
      const entry = ensure(hub, run.wi);
      entry.run = run;
      entry.guard = hubSource.guard;
    }
    for (const claim of hubSource.manual?.list() ?? []) {
      const entry = entries.get(`${hub}\0${claim.work_item_id}`);
      if (entry) entry.held = true;
    }
  }

  const dispatches = sessionDispatches(source.letters(), snapshot.chains.tailOf);
  const from = query.from ?? 0;
  const to = query.to ?? Number.MAX_SAFE_INTEGER;
  const unbounded = query.from === undefined && query.to === undefined;
  const work: TicketWork[] = [];

  for (const entry of entries.values()) {
    const { progress } = describeTicketRun(entry.guard, entry.run, snapshot);
    if (!progress && entry.rows.length === 0) continue;
    const { item, open } = buildTicketWork(entry, progress, source, snapshot, dispatches, now);
    if (open || unbounded || (item.moved !== undefined && item.moved >= from && item.moved <= to)) {
      work.push(item);
    }
  }

  work.sort((a, b) => (b.moved ?? 0) - (a.moved ?? 0) || a.hub.localeCompare(b.hub) || a.wi.localeCompare(b.wi));
  return { since, work };
}
