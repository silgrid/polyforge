import { isRunID, RunsScope, type FailReason, type RunState, type TrailReply, type TrailRow } from '@polyforge/contract';
import { sessionIDOf, type Message } from '@polyforge/messaging';
import type { StoredLetter } from '@polyforge/messaging/host';
import { readSessionSnapshot, type LiveRunState, type RecordedTurn, type SessionChains } from '@polyforge/session/host';
import { readTicketSessions, type TicketSessionRow } from './ticket-sessions.ts';
import { describeTicketRun, sessionAgentName, sessionHarness, sessionTitle, type DashboardWorkSource } from './work.ts';

export type TicketTrailQuery = { hub: string; wi: string };

type Outcome = { state?: RunState; why?: FailReason; end?: number };

const kindRank: Record<TrailRow['kind'], number> = {
  filed: 0,
  claimed: 1,
  start: 2,
  wait: 2,
  returned: 2,
  closed: 3,
};

function outcomeOf(turn: RecordedTurn, live: LiveRunState | undefined, isLast: boolean): Outcome {
  const end = turn.end !== undefined ? { end: turn.end } : {};
  if (turn.how === 'done') return { state: 'done', ...end };
  if (turn.how === 'failed') return { state: 'failed', why: turn.reason ?? 'other', ...end };
  if (turn.how) return { state: 'stopped', ...end };
  return isLast && live ? { state: live } : { state: 'broken' };
}

function taskLettersFor(letters: readonly StoredLetter[], targets: ReadonlySet<string>, heir: (id: string) => string): Map<string, Message[]> {
  const seen = new Set<string>();
  const byTarget = new Map<string, Message[]>();
  for (const { message } of letters) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    if (message.task === undefined || message.notice || message.source === 'system' || message.status === 'failed') continue;
    const rawTo = sessionIDOf(message.to);
    if (!rawTo) continue;
    const tailId = heir(rawTo);
    if (!targets.has(tailId)) continue;
    const list = byTarget.get(tailId) ?? [];
    list.push(message);
    byTarget.set(tailId, list);
  }
  for (const list of byTarget.values()) list.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return byTarget;
}

function fromLabel(sid: string | undefined, chains: SessionChains, stepBySession: ReadonlyMap<string, string>, fallback?: string): string | undefined {
  if (!sid) return fallback;
  const tailId = chains.tailOf(sid);
  return stepBySession.get(tailId) ?? sessionTitle(chains.byTail.get(tailId), fallback);
}

function enrichWorkflowRow(row: TrailRow, source: DashboardWorkSource, chains: SessionChains): TrailRow {
  const harness = row.session ? sessionHarness(chains.byTail.get(row.session)) : undefined;
  const copy: TrailRow = { ...row, ...(harness ? { harness } : {}) };
  if (copy.kind === 'start') {
    if (!copy.to && copy.step) copy.to = copy.step;
    if (copy.state === 'running' && copy.session) copy.state = source.liveState(copy.session) ?? 'running';
  } else if (copy.kind === 'wait' && !copy.from && copy.step) {
    copy.from = copy.step;
  }
  return copy;
}

function childTrailRows(
  childTail: string,
  startRows: readonly TicketSessionRow[],
  childLetters: readonly Message[] | undefined,
  source: DashboardWorkSource,
  chains: SessionChains,
  stepBySession: ReadonlyMap<string, string>,
): TrailRow[] {
  const chain = chains.byTail.get(childTail);
  const turns = chain?.turns ?? [];
  const harness = sessionHarness(chain);
  const to = sessionAgentName(source, chain);
  const live = source.liveState(childTail);

  const dispatches = childLetters && childLetters.length > 0
    ? childLetters.map(msg => ({
      at: Date.parse(msg.at),
      from: fromLabel(sessionIDOf(String(msg.from)) ?? startRows[0]?.by, chains, stepBySession, msg.sender?.name),
      turnIdx: turns.findIndex(turn => turn.letter === msg.id),
    }))
    : startRows.map(row => ({
      at: row.at,
      from: fromLabel(row.by, chains, stepBySession),
      turnIdx: startRows.length === 1 && turns.length > 0 ? turns.length - 1 : -1,
    }));

  return dispatches.map((entry, i) => {
    let outcome: Outcome = {};
    if (entry.turnIdx >= 0) {
      const nextIdx = dispatches.slice(i + 1).find(item => item.turnIdx > entry.turnIdx)?.turnIdx;
      const endIdx = nextIdx !== undefined ? nextIdx - 1 : turns.length - 1;
      outcome = outcomeOf(turns[endIdx]!, live, endIdx === turns.length - 1);
    } else if (i === dispatches.length - 1 && live) {
      outcome = { state: live };
    }
    return {
      at: entry.at,
      kind: 'start',
      ...(entry.from ? { from: entry.from } : {}),
      to,
      session: childTail,
      ...(harness ? { harness } : {}),
      round: i + 1,
      ...outcome,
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

  const rows: TrailRow[] = (progress?.trail ?? []).map(row => enrichWorkflowRow(row, source, chains));
  const startsByChild = new Map<string, TicketSessionRow[]>();
  for (const row of ticketRows) {
    const tailId = chains.tailOf(row.session);
    if (row.how === 'claim' || row.how === 'submit') {
      const chain = chains.byTail.get(tailId);
      const harness = sessionHarness(chain);
      rows.push({
        at: row.at,
        kind: 'claimed',
        from: sessionTitle(chain),
        session: tailId,
        ...(harness ? { harness } : {}),
      });
      continue;
    }
    const list = startsByChild.get(tailId) ?? [];
    list.push(row);
    startsByChild.set(tailId, list);
  }

  const byChild = startsByChild.size > 0
    ? taskLettersFor(source.letters(), new Set(startsByChild.keys()), chains.tailOf)
    : new Map<string, Message[]>();
  for (const [childTail, startRows] of startsByChild) {
    rows.push(...childTrailRows(childTail, startRows, byChild.get(childTail), source, chains, stepBySession));
  }

  rows.sort((a, b) => a.at - b.at || kindRank[a.kind] - kindRank[b.kind]);

  const butlerKey = `${query.hub}/${query.wi}`;
  const stepPrefix = `${butlerKey}/`;
  const hasSubmit = ticketRows.some(row => row.how === 'submit');
  const hasWorkflowTurn = records.turns.some(turn => turn.butler === butlerKey || turn.step?.startsWith(stepPrefix) === true);
  const pruned = ledger.length === 0 && (run !== undefined || hasSubmit || hasWorkflowTurn);

  return { rows, ...(pruned ? { pruned: true as const } : {}) };
}
