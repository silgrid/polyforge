import type { AgentRun, TurnRow, TurnsReply } from '@polyforge/contract';
import { readSessionSnapshot, turnOutcome, withSince, type SessionChain, type SessionSnapshot } from './records.ts';
import { buildAgentRun, type DashboardSessionSource } from './runs.ts';

export type TurnsQuery = { from: number; to: number };

export function dashboardTurns(
  source: DashboardSessionSource,
  query: TurnsQuery,
  snapshot = readSessionSnapshot(source.state, source.store),
): TurnsReply {
  const now = source.now();
  const { records, chains } = snapshot;
  const turns: TurnRow[] = [];
  const used: SessionChain[] = [];

  for (const chain of chains.agentChains) {
    if (chain.turns.length === 0) continue;
    const live = chain.tail ? source.liveState(chain.tail.id) : undefined;
    const lastIndex = chain.turns.length - 1;
    let matched = false;
    for (let i = 0; i < chain.turns.length; i++) {
      const turn = chain.turns[i]!;
      const outcome = turnOutcome(turn, live, i === lastIndex);
      const effectiveEnd = outcome.end ?? (outcome.state === 'broken' ? turn.at : now);
      if (effectiveEnd < query.from || turn.at > query.to) continue;
      turns.push({
        session: chain.tailId,
        at: turn.at,
        ...(outcome.end !== undefined ? { end: outcome.end } : {}),
        state: outcome.state,
        ...(outcome.why !== undefined ? { why: outcome.why } : {}),
      });
      matched = true;
    }
    if (matched) used.push(chain);
  }

  turns.sort((a, b) => a.at - b.at);
  const runs: AgentRun[] = used.map(chain => buildAgentRun(chain, source, chains, now));
  runs.sort((a, b) => b.at - a.at);
  return withSince(records.since, { runs, turns });
}
