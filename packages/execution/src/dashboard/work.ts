import { harnessLabel, isRunID, RunsScope, type Harness, type LocalCardFacts, type TicketWork, type WorkReply } from '@polyforge/contract';
import { sessionDispatches, type StoredLetter } from '@polyforge/messaging/host';
import {
  failureReasonOf, readSessionSnapshot, resolveAgent, sessionLabel,
  type LiveRunState, type SessionChain, type SessionSnapshot, type SessionStore,
} from '@polyforge/session/host';
import { describeRun, type LedgerEntry, type Run, type RunProgress, type WorkflowLedgerSource } from '@polyforge/workflow/host';
import type { SessionClaims } from '@polyforge/workitem';
import { readTicketSessions, type TicketSessionRow } from './ticket-sessions.ts';

export type TicketHubSource = {
  guard: WorkflowLedgerSource;
  manual?: Pick<SessionClaims, 'list'>;
};

export type PlaceCell = {
  guard: { placeOf(wi: string): { project: string; boundTo?: string } | undefined };
};

export function runPlaceOf(
  cells: ReadonlyMap<string, PlaceCell>,
  hub: string,
  wi: string,
): string | undefined {
  const place = cells.get(hub)?.guard.placeOf(wi);
  if (!place) return undefined;
  if (hub === RunsScope.hub) return place.boundTo;
  return place.project ? `${hub}/${place.project}` : undefined;
}

export function waitingTickets(facts: LocalCardFacts | undefined): Set<string> {
  const ids = new Set<string>(facts?.questions);
  for (const run of facts?.runs ?? []) {
    if (run.status === 'needs_owner' || run.awaiting === 'owner') ids.add(run.wi);
  }
  return ids;
}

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

type Attached = { session: string; at: number; step?: string; live: boolean; started: boolean };

type TicketEntry = {
  hub: string;
  wi: string;
  rows: TicketSessionRow[];
  run?: Run;
  guard?: WorkflowLedgerSource;
  held: boolean;
};

export function sessionHarness(chain: SessionChain | undefined): Harness | undefined {
  return chain?.tail?.harness ?? chain?.head?.harness ?? chain?.turns.at(-1)?.harness;
}

export function sessionAgentName(
  source: DashboardWorkSource,
  chain: SessionChain | undefined,
  step?: string,
): string {
  const agent = chain && resolveAgent(chain, source);
  if (agent) return agent.name;
  if (step) return step;
  const harness = sessionHarness(chain);
  return harness ? `临时开的 ${harnessLabel(harness)}` : '已删的会话';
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
): { main?: TicketWork['main']; claimed: boolean; attached: Attached[] } {
  const { chains } = snapshot;
  const byId = new Map<string, Attached>();
  for (const ref of progress?.sessions ?? []) {
    byId.set(ref.session, {
      session: ref.session,
      at: ref.at,
      step: ref.step,
      live: Boolean(ref.live || source.liveState(ref.session)),
      started: false,
    });
  }

  let mainRow: TicketSessionRow | undefined;
  for (const row of rows) {
    if (row.how === 'claim' || row.how === 'submit') {
      if (!mainRow || row.at >= mainRow.at) mainRow = row;
      continue;
    }
    const tailId = chains.tailOf(row.session);
    if (!byId.has(tailId)) {
      byId.set(tailId, { session: tailId, at: row.at, live: Boolean(source.liveState(tailId)), started: true });
    }
  }

  const mainId = mainRow ? chains.tailOf(mainRow.session) : undefined;
  const main = mainId ? { session: mainId, title: sessionLabel(chains.byTail.get(mainId)?.tail, '新会话') } : undefined;
  return {
    main,
    claimed: mainRow?.how === 'claim',
    attached: [...byId.values()].sort((a, b) => a.at - b.at),
  };
}

type WorkBuildContext = {
  source: DashboardWorkSource;
  snapshot: SessionSnapshot;
  dispatches: ReadonlyMap<string, number>;
  now: number;
};

function buildTicketWork(
  entry: TicketEntry,
  progress: RunProgress | undefined,
  context: WorkBuildContext,
): { item: TicketWork; moved: number; open: boolean } {
  const { source, snapshot, dispatches, now } = context;
  const { chains } = snapshot;
  const { main, claimed, attached } = collectAttached(entry.rows, progress, source, snapshot);
  let rounds = progress?.rounds ?? 0;
  let moved = progress?.moved ?? entry.rows[0]!.at;
  for (const row of entry.rows) moved = Math.max(moved, row.at);

  const sessions: TicketWork['sessions'] = [];
  for (const ref of attached) {
    if (ref.started) rounds = Math.max(rounds, 1, dispatches.get(ref.session) ?? 0);
    const chain = chains.byTail.get(ref.session);
    const lastTurn = chain?.turns.at(-1);
    if (lastTurn) moved = Math.max(moved, lastTurn.end ?? lastTurn.at);
    if (ref.live) moved = Math.max(moved, now);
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

  if (claimed && attached.length === 0 && main) {
    const mainTurn = chains.byTail.get(main.session)?.turns.at(-1);
    if (mainTurn) moved = Math.max(moved, mainTurn.end ?? mainTurn.at);
    if (source.liveState(main.session)) moved = Math.max(moved, now);
  }

  const open = (progress !== undefined && progress.end === undefined) || entry.held;
  return {
    moved,
    open,
    item: {
      hub: entry.hub,
      wi: entry.wi,
      ...(main ? { main } : {}),
      ...(progress ? { steps: progress.steps.map(step => ({ name: step.name, state: step.state })) } : {}),
      ...(progress?.wait ? { wait: progress.wait } : {}),
      moved,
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
  const context: WorkBuildContext = { source, snapshot, dispatches, now };
  const from = query.from ?? 0;
  const to = query.to ?? Number.MAX_SAFE_INTEGER;
  const work: TicketWork[] = [];

  for (const entry of entries.values()) {
    const { progress } = describeTicketRun(entry.guard, entry.run, snapshot);
    if (!progress && entry.rows.length === 0) continue;
    const { item, moved, open } = buildTicketWork(entry, progress, context);
    if (open || (moved >= from && moved <= to)) work.push(item);
  }

  work.sort((a, b) => (b.moved ?? 0) - (a.moved ?? 0) || a.hub.localeCompare(b.hub) || a.wi.localeCompare(b.wi));
  return { since, work };
}
