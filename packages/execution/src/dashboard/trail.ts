import { isRunID, RunsScope, type FailReason, type RunState, type TrailReply, type TrailRow } from '@polyforge/contract';
import { sessionIDOf, type Message } from '@polyforge/messaging';
import { sessionDispatchLetters } from '@polyforge/messaging/host';
import {
  readSessionSnapshot, sessionLabel, turnOutcome,
  type SessionChains,
} from '@polyforge/session/host';
import { readTicketSessions, type TicketSessionRow } from './ticket-sessions.ts';
import { describeTicketRun, sessionAgentName, sessionHarness, type DashboardWorkSource } from './work.ts';

export type TicketTrailQuery = { hub: string; wi: string };

type Outcome = { state?: RunState; why?: FailReason; end?: number };

type TrailContext = {
  source: DashboardWorkSource;
  chains: SessionChains;
  stepBySession: ReadonlyMap<string, string>;
};

function senderInfo(
  sid: string | undefined,
  chains: SessionChains,
  stepBySession: ReadonlyMap<string, string>,
  fallback?: string,
): { from?: string; step?: string } {
  if (!sid) return fallback ? { from: fallback } : {};
  const tailId = chains.tailOf(sid);
  const step = stepBySession.get(tailId);
  if (step) return { from: step, step };
  const tail = chains.byTail.get(tailId)?.tail;
  const from = tail ? sessionLabel(tail, '新会话') : (fallback ?? '已删的会话');
  return { from };
}

function enrichWorkflowRow(
  row: TrailRow,
  source: DashboardWorkSource,
  chains: SessionChains,
): TrailRow {
  const chain = row.session ? chains.byTail.get(row.session) : undefined;
  const harness = sessionHarness(chain);
  const copy: TrailRow = { ...row, ...(harness ? { harness } : {}) };
  if (copy.kind === 'start') {
    copy.to = copy.session ? sessionAgentName(source, chain, copy.step) : copy.step;
    if (copy.state === 'running' && copy.session) copy.state = source.liveState(copy.session) ?? 'running';
  } else if (copy.kind === 'wait' && copy.step) {
    copy.from = copy.step;
  }
  return copy;
}

function childTrailRows(
  childTail: string,
  startRow: TicketSessionRow,
  childLetters: readonly Message[] | undefined,
  context: TrailContext,
): TrailRow[] {
  const { source, chains, stepBySession } = context;
  const chain = chains.byTail.get(childTail);
  const turns = chain?.turns ?? [];
  const harness = sessionHarness(chain);
  const to = sessionAgentName(source, chain);
  const live = source.liveState(childTail);

  const dispatches = childLetters && childLetters.length > 0
    ? childLetters.map(msg => ({
      at: Date.parse(msg.at),
      ...senderInfo(sessionIDOf(String(msg.from)) ?? startRow.by, chains, stepBySession, msg.sender?.name),
      turnIdx: turns.findIndex(turn => turn.letter === msg.id),
    }))
    : [{
      at: startRow.at,
      ...senderInfo(startRow.by, chains, stepBySession),
      turnIdx: turns.length - 1,
    }];

  return dispatches.map((entry, i) => {
    let outcome: Outcome = {};
    if (entry.turnIdx >= 0) {
      const nextIdx = dispatches.slice(i + 1).find(item => item.turnIdx > entry.turnIdx)?.turnIdx;
      const endIdx = nextIdx !== undefined ? nextIdx - 1 : turns.length - 1;
      outcome = turnOutcome(turns[endIdx]!, live, endIdx === turns.length - 1);
    } else if (i === dispatches.length - 1 && live) {
      outcome = { state: live };
    }
    return {
      at: entry.at,
      ...(outcome.end !== undefined ? { end: outcome.end } : {}),
      kind: 'start',
      ...(entry.from ? { from: entry.from } : {}),
      to,
      session: childTail,
      ...(harness ? { harness } : {}),
      ...(entry.step ? { step: entry.step } : {}),
      round: i + 1,
      ...(outcome.state ? { state: outcome.state } : {}),
      ...(outcome.why ? { why: outcome.why } : {}),
    };
  });
}

export function dashboardTicketTrail(
  source: DashboardWorkSource,
  query: TicketTrailQuery,
  snapshot = readSessionSnapshot(source.state, source.store),
): TrailReply {
  if (query.hub === RunsScope.hub || isRunID(query.wi)) return { rows: [] };
  const { records, chains } = snapshot;
  const guard = source.hubs.get(query.hub)?.guard;
  const run = guard?.list().find(item => item.wi === query.wi);
  const { ledger, progress } = describeTicketRun(guard, run, snapshot);
  const ticketRows = readTicketSessions(source.state).filter(row => row.hub === query.hub && row.wi === query.wi);

  const stepBySession = new Map<string, string>();
  for (const ref of progress?.sessions ?? []) stepBySession.set(ref.session, ref.step);

  const rows: TrailRow[] = [];
  const startsByChild = new Map<string, TicketSessionRow>();
  for (const row of ticketRows) {
    const tailId = chains.tailOf(row.session);
    if (row.how === 'claim' || row.how === 'submit') {
      const chain = chains.byTail.get(tailId);
      const harness = sessionHarness(chain);
      rows.push({
        at: row.at,
        kind: 'claimed',
        from: sessionLabel(chain?.tail, '新会话'),
        session: tailId,
        ...(harness ? { harness } : {}),
      });
    } else if (!startsByChild.has(tailId)) {
      startsByChild.set(tailId, row);
    }
  }

  for (const row of progress?.trail ?? []) rows.push(enrichWorkflowRow(row, source, chains));

  const byChild = startsByChild.size > 0
    ? sessionDispatchLetters(source.letters(), chains.tailOf)
    : new Map<string, Message[]>();
  const trailContext: TrailContext = { source, chains, stepBySession };
  for (const [childTail, startRow] of startsByChild) {
    rows.push(...childTrailRows(childTail, startRow, byChild.get(childTail), trailContext));
  }

  rows.sort((a, b) => a.at - b.at);

  const butlerKey = `${query.hub}/${query.wi}`;
  const stepPrefix = `${butlerKey}/`;
  const hasWorkflowTurn = records.turns.some(turn => turn.butler === butlerKey || turn.step?.startsWith(stepPrefix) === true);
  const pruned = ledger.length === 0 && hasWorkflowTurn;

  return { rows, ...(pruned ? { pruned: true as const } : {}) };
}
