import type { AgentRun, TurnRow, TurnsReply } from '@polyforge/contract';
import { isAgentRunChain, turnOutcome } from './records.ts';
import { collectAgentRuns, type DashboardSessionSource } from './runs.ts';

export type TurnsQuery = { from: number; to: number };

export function dashboardTurns(source: DashboardSessionSource, query: TurnsQuery): TurnsReply {
  const now = source.now?.() ?? Date.now();
  const { since, chains, byTail } = collectAgentRuns(source);
  const turns: TurnRow[] = [];
  const used = new Set<string>();

  for (const chain of chains.chains) {
    if (!isAgentRunChain(chain) || chain.turns.length === 0) continue;
    const live = chain.tail ? source.liveState?.(chain.tail.id) : undefined;
    const lastIndex = chain.turns.length - 1;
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
      used.add(chain.tailId);
    }
  }

  turns.sort((a, b) => a.at - b.at);
  const runs = [...used].flatMap(id => {
    const run = byTail.get(id);
    return run ? [run] : [];
  }) as AgentRun[];
  runs.sort((a, b) => b.at - a.at);
  return { ...(since !== undefined ? { since } : {}), runs, turns };
}
