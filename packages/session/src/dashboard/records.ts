import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { FailReason, RunState } from '@polyforge/contract';
import { authoring, editsDraft } from '../agent-drafts.ts';
import { skillAuthoring } from '../skill-drafts.ts';
import type { Session, SessionStore } from '../store.ts';
import type { TurnEndRow, TurnLinkRow, TurnStartRow, TurnUsage } from '../turn-record.ts';

export type LiveRunState = 'running' | 'awaiting' | 'background';
export type RecordedTurn = TurnStartRow & {
  end?: number;
  how?: TurnEndRow['how'];
  reason?: FailReason;
  model?: string;
  usage?: TurnUsage;
};
export type TurnRecords = { since?: number; turns: RecordedTurn[]; bySession: Map<string, RecordedTurn[]>; links: TurnLinkRow[] };
export type SessionChain = { headId: string; tailId: string; head?: Session; tail?: Session; turns: RecordedTurn[] };
export type SessionChains = {
  chains: SessionChain[];
  agentChains: SessionChain[];
  byTail: Map<string, SessionChain>;
  tailOf(id: string): string;
};
export type SessionSnapshot = { records: TurnRecords; chains: SessionChains };

type ParsedMonth = { size: number; mtimeMs: number; starts: TurnStartRow[]; ends: TurnEndRow[]; links: TurnLinkRow[] };

export const draftAgents = new Set<string>([authoring.id, skillAuthoring.id]);
const monthCache = new Map<string, ParsedMonth>();
const recordsCache = new Map<string, { stamp: string; records: TurnRecords }>();

function parseMonth(path: string, size: number, mtimeMs: number): ParsedMonth {
  const cached = monthCache.get(path);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached;
  const starts: TurnStartRow[] = [];
  const ends: TurnEndRow[] = [];
  const links: TurnLinkRow[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if ('openedBy' in row) starts.push(row as unknown as TurnStartRow);
    else if ('how' in row) ends.push(row as unknown as TurnEndRow);
    else if ('from' in row) links.push(row as unknown as TurnLinkRow);
  }
  const parsed: ParsedMonth = { size, mtimeMs, starts, ends, links };
  monthCache.set(path, parsed);
  return parsed;
}

export function withSince<T extends object>(since: number | undefined, body: T): T & { since?: number } {
  return since === undefined ? body : { since, ...body };
}

export function countBefore<T extends { at: number; project?: string }, V>(
  items: readonly T[],
  before: number | undefined,
  span: number,
  step: (prev: V | undefined, item: T) => V,
): Record<string, V> {
  const counts: Record<string, V> = {};
  if (before === undefined) return counts;
  const end = before + span;
  for (const item of items) {
    if (item.at < before || item.at >= end) continue;
    const key = item.project ?? '';
    counts[key] = step(counts[key], item);
  }
  return counts;
}

function mergeTurn(start: TurnStartRow, end: TurnEndRow | undefined): RecordedTurn {
  if (!end) return { ...start };
  return {
    ...start,
    end: end.at,
    how: end.how,
    ...(end.reason ? { reason: end.reason } : {}),
    ...(end.model ? { model: end.model } : {}),
    ...(end.usage ? { usage: end.usage } : {}),
  };
}

export function readTurnRecords(state: string): TurnRecords {
  const dir = join(state, 'turns');
  let names: string[];
  try {
    names = readdirSync(dir).filter(name => name.endsWith('.jsonl')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { turns: [], bySession: new Map(), links: [] };
    throw error;
  }

  const files = names.map(name => {
    const path = join(dir, name);
    const info = statSync(path);
    return { name, path, size: info.size, mtimeMs: info.mtimeMs };
  });
  const stamp = files.map(file => `${file.name}:${file.size}:${file.mtimeMs}`).join('|');
  const hit = recordsCache.get(dir);
  if (hit && hit.stamp === stamp) return hit.records;

  const rawStarts: TurnStartRow[] = [];
  const ends = new Map<string, TurnEndRow>();
  const links: TurnLinkRow[] = [];
  for (const file of files) {
    const month = parseMonth(file.path, file.size, file.mtimeMs);
    for (const start of month.starts) rawStarts.push(start);
    for (const end of month.ends) ends.set(end.turn, end);
    for (const link of month.links) links.push(link);
  }

  let since: number | undefined;
  const turns: RecordedTurn[] = [];
  const bySession = new Map<string, RecordedTurn[]>();
  for (const start of rawStarts) {
    const turn = mergeTurn(start, ends.get(start.turn));
    turns.push(turn);
    if (since === undefined || turn.at < since) since = turn.at;
    const list = bySession.get(turn.session) ?? [];
    list.push(turn);
    bySession.set(turn.session, list);
  }

  turns.sort((a, b) => a.at - b.at);
  for (const list of bySession.values()) list.sort((a, b) => a.at - b.at);
  const records = withSince(since, { turns, bySession, links });
  recordsCache.set(dir, { stamp, records });
  return records;
}

function isAgentRunSession(session: Session): boolean {
  if (session.dispatch === 'step') return false;
  if (session.kind || session.butler || session.taking) return false;
  if (editsDraft(session)) return false;
  return Boolean(session.agent || session.startedBy || session.timer);
}

function isAgentRunChain(chain: SessionChain): boolean {
  if (chain.tail) return isAgentRunSession(chain.tail);
  if (chain.head) return isAgentRunSession(chain.head);
  if (chain.turns.length === 0) return false;
  for (const turn of chain.turns) {
    if (turn.step || turn.butler || turn.workflow) return false;
    if (turn.agent && draftAgents.has(turn.agent)) return false;
  }
  return chain.turns.some(turn => Boolean(turn.agent || turn.startedBy || turn.openedBy === 'timer'));
}

export function turnOutcome(turn: RecordedTurn, live: LiveRunState | undefined, isLast: boolean): { state: RunState; why?: FailReason; end?: number } {
  if (turn.how === 'done') return { state: 'done', end: turn.end };
  if (turn.how === 'failed') return { state: 'failed', why: turn.reason ?? 'other', end: turn.end };
  if (turn.how) return { state: 'stopped', end: turn.end };
  return isLast && live ? { state: live } : { state: 'broken' };
}

export function failureReasonOf(records: TurnRecords, sessionId: string, chains?: SessionChains): FailReason | undefined {
  const list = chains ? chains.byTail.get(chains.tailOf(sessionId))?.turns : records.bySession.get(sessionId);
  const last = list?.at(-1);
  if (!last || last.how !== 'failed') return undefined;
  return last.reason ?? 'other';
}

export function buildSessionChains(store: Pick<SessionStore, 'sessions'>, records: TurnRecords): SessionChains {
  const nodes = new Set<string>([...store.sessions.keys(), ...records.bySession.keys()]);
  const nodeTime = (id: string) => store.sessions.get(id)?.createdAt ?? records.bySession.get(id)?.[0]?.at ?? Number.MAX_SAFE_INTEGER;
  const nextOf = new Map<string, string>();
  const prevOf = new Map<string, string>();

  function link(from: string, to: string) {
    if (from === to || !nodes.has(from) || !nodes.has(to) || nextOf.has(from)) return;
    nextOf.set(from, to);
    const existing = prevOf.get(to);
    if (!existing || nodeTime(from) < nodeTime(existing)) prevOf.set(to, from);
  }

  for (const row of records.links) link(row.from, row.to);
  for (const session of store.sessions.values()) {
    if (session.continues) link(session.continues, session.id);
  }
  for (const session of store.sessions.values()) {
    if (session.handedTo) link(session.id, session.handedTo);
  }

  const tailOf = (id: string): string => {
    let last = id;
    while (nextOf.has(last)) last = nextOf.get(last)!;
    let kept: string | undefined = last;
    while (kept && !store.sessions.has(kept)) kept = prevOf.get(kept);
    return kept ?? last;
  };

  const groups = new Map<string, string[]>();
  for (const id of nodes) {
    const tailId = tailOf(id);
    const list = groups.get(tailId) ?? [];
    list.push(id);
    groups.set(tailId, list);
  }

  const chains: SessionChain[] = [];
  const agentChains: SessionChain[] = [];
  const byTail = new Map<string, SessionChain>();
  for (const [tailId, members] of groups) {
    let headId = tailId;
    while (prevOf.has(headId)) headId = prevOf.get(headId)!;
    const turns = members.length === 1
      ? records.bySession.get(tailId) ?? []
      : members.flatMap(id => records.bySession.get(id) ?? []).sort((a, b) => a.at - b.at);
    const chain: SessionChain = { headId, tailId, head: store.sessions.get(headId), tail: store.sessions.get(tailId), turns };
    chains.push(chain);
    byTail.set(tailId, chain);
    if (isAgentRunChain(chain)) agentChains.push(chain);
  }

  return { chains, agentChains, byTail, tailOf };
}

export function readSessionSnapshot(state: string, store: Pick<SessionStore, 'sessions'>): SessionSnapshot {
  const records = readTurnRecords(state);
  const chains = buildSessionChains(store, records);
  return { records, chains };
}
