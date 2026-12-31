import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FailReason, Harness, RunState } from '@polyforge/contract';
import { authoring, editsDraft } from '../agent-drafts.ts';
import type { SessionHost } from '../host.ts';
import { skillAuthoring } from '../skill-drafts.ts';
import type { Session, SessionStore } from '../store.ts';
import type { TurnEndHow } from '../turn-record.ts';

export type LiveRunState = 'running' | 'awaiting' | 'background';

export type RecordedTurn = {
  turn: string;
  at: number;
  session: string;
  harness: Harness;
  openedBy: string;
  agent?: string;
  project?: string;
  startedBy?: string;
  timer?: string;
  step?: string;
  butler?: string;
  workflow?: string;
  end?: number;
  how?: TurnEndHow;
  reason?: FailReason;
  model?: string;
};

export type TurnRecords = {
  since?: number;
  turns: RecordedTurn[];
  bySession: Map<string, RecordedTurn[]>;
};

export type SessionChain = {
  headId: string;
  tailId: string;
  head?: Session;
  tail?: Session;
  turns: RecordedTurn[];
};

export type SessionChains = {
  chains: SessionChain[];
  tailOf(id: string): string;
};

type EndRow = { turn: string; at: number; how: TurnEndHow; reason?: FailReason; model?: string };

const draftAgents = new Set<string>([authoring.id, skillAuthoring.id]);

export function readTurnRecords(state: string): TurnRecords {
  const dir = join(state, 'turns');
  let files: string[];
  try {
    files = readdirSync(dir).filter(name => name.endsWith('.jsonl')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { turns: [], bySession: new Map() };
    throw error;
  }

  const starts: RecordedTurn[] = [];
  const ends = new Map<string, EndRow>();

  for (const file of files) {
    const text = readFileSync(join(dir, file), 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof row.turn !== 'string' || typeof row.at !== 'number') continue;
      if (typeof row.openedBy === 'string' && typeof row.session === 'string' && typeof row.harness === 'string') {
        starts.push(row as unknown as RecordedTurn);
      } else if (typeof row.how === 'string') {
        ends.set(row.turn, row as unknown as EndRow);
      }
    }
  }

  let since: number | undefined;
  const bySession = new Map<string, RecordedTurn[]>();
  for (const turn of starts) {
    const end = ends.get(turn.turn);
    if (end) {
      turn.end = end.at;
      turn.how = end.how;
      if (end.reason) turn.reason = end.reason;
      if (end.model) turn.model = end.model;
    }
    if (since === undefined || turn.at < since) since = turn.at;
    const list = bySession.get(turn.session) ?? [];
    list.push(turn);
    bySession.set(turn.session, list);
  }

  starts.sort((a, b) => a.at - b.at);
  for (const list of bySession.values()) list.sort((a, b) => a.at - b.at);
  return { ...(since !== undefined ? { since } : {}), turns: starts, bySession };
}

export function isAgentRunSession(session: Session): boolean {
  if (session.dispatch === 'step' || session.kind || session.butler || session.taking || editsDraft(session)) {
    return false;
  }
  return Boolean(session.agent || session.startedBy || session.timer);
}

export function isAgentRunChain(chain: SessionChain): boolean {
  if (chain.tail) return isAgentRunSession(chain.tail);
  if (chain.head) return isAgentRunSession(chain.head);
  if (chain.turns.length === 0) return false;
  const excluded = chain.turns.some(
    turn => Boolean(turn.step || turn.butler || turn.workflow || (turn.agent && draftAgents.has(turn.agent))),
  );
  return !excluded && chain.turns.some(turn => Boolean(turn.agent || turn.startedBy || turn.openedBy === 'timer'));
}

export function liveStateOf(
  hosts: ReadonlyMap<string, Pick<SessionHost, 'status'>>,
  switching?: (id: string) => boolean,
): (id: string) => LiveRunState | undefined {
  return id => {
    const status = hosts.get(id)?.status();
    if (status?.awaitingInput) return 'awaiting';
    if (status?.running || switching?.(id)) return 'running';
    if (status?.background) return 'background';
    return undefined;
  };
}

export function turnOutcome(
  turn: RecordedTurn,
  live: LiveRunState | undefined,
  isLast: boolean,
): { state: RunState; why?: FailReason; end?: number } {
  if (turn.how === 'done') return { state: 'done', end: turn.end };
  if (turn.how === 'failed') return { state: 'failed', why: turn.reason ?? 'other', end: turn.end };
  if (turn.how) return { state: 'stopped', end: turn.end };
  return isLast && live ? { state: live } : { state: 'broken' };
}

export function buildSessionChains(store: Pick<SessionStore, 'sessions'>, records: TurnRecords): SessionChains {
  const nodes = new Set<string>([...store.sessions.keys(), ...records.bySession.keys()]);
  const nextOf = new Map<string, string>();
  for (const session of store.sessions.values()) {
    if (session.continues) {
      nodes.add(session.continues);
      nextOf.set(session.continues, session.id);
    }
  }
  for (const session of store.sessions.values()) {
    if (session.handedTo && nodes.has(session.handedTo)) {
      nextOf.set(session.id, session.handedTo);
    }
  }

  const tailOf = (id: string): string => {
    const seen = new Set<string>();
    let current = id;
    while (!seen.has(current)) {
      seen.add(current);
      const next = nextOf.get(current);
      if (!next) break;
      current = next;
    }
    return current;
  };

  const groups = new Map<string, string[]>();
  for (const id of nodes) {
    const tailId = tailOf(id);
    const list = groups.get(tailId) ?? [];
    list.push(id);
    groups.set(tailId, list);
  }

  const hasPrev = new Set(nextOf.values());
  const nodeTime = (id: string) =>
    store.sessions.get(id)?.createdAt ?? records.bySession.get(id)?.[0]?.at ?? Number.MAX_SAFE_INTEGER;

  const chains: SessionChain[] = [];
  for (const [tailId, members] of groups) {
    const roots = members.filter(id => !hasPrev.has(id));
    const headPool = roots.length > 0 ? roots : members;
    const headId = headPool.reduce((best, id) => (nodeTime(id) < nodeTime(best) ? id : best));
    const turns = members.flatMap(id => records.bySession.get(id) ?? []).sort((a, b) => a.at - b.at);
    chains.push({
      headId,
      tailId,
      head: store.sessions.get(headId),
      tail: store.sessions.get(tailId),
      turns,
    });
  }

  return { chains, tailOf };
}
