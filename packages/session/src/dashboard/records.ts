import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { FailReason, RunState } from '@polyforge/contract';
import { authoring, editsDraft } from '../agent-drafts.ts';
import { skillAuthoring } from '../skill-drafts.ts';
import type { Session, SessionStore } from '../store.ts';
import type { TurnEndRow, TurnLinkRow, TurnStartRow, TurnUsage } from '../turn-record.ts';

export type LiveRunState = 'running' | 'awaiting' | 'background';
export type LiveStatusSource = {
  hosts: ReadonlyMap<string, { status(): { awaitingInput?: boolean; running?: boolean; background?: number } }>;
  switching(id: string): boolean;
};

export function sessionLiveState(source: LiveStatusSource, id: string): LiveRunState | undefined {
  const status = source.hosts.get(id)?.status();
  if (status?.awaitingInput) return 'awaiting';
  if (status?.running || source.switching(id)) return 'running';
  if (status?.background) return 'background';
  return undefined;
}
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

type FileInfo = { name: string; path: string; size: number; mtimeMs: number; ino: number };
type RecordsState = {
  files: Map<string, FileInfo>;
  byTurn: Map<string, RecordedTurn>;
  pendingEnds: Map<string, TurnEndRow>;
  records: TurnRecords;
};

export const draftAgents = new Set<string>([authoring.id, skillAuthoring.id]);
const recordsCache = new Map<string, RecordsState>();

function readSlice(path: string, start: number, end: number): string {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(end - start);
    let pos = 0;
    while (pos < buf.length) {
      const n = readSync(fd, buf, pos, buf.length - pos, start + pos);
      if (n === 0) break;
      pos += n;
    }
    return buf.toString('utf8', 0, pos);
  } finally {
    closeSync(fd);
  }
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

function applyEnd(turn: RecordedTurn, end: TurnEndRow): void {
  turn.end = end.at;
  turn.how = end.how;
  if (end.reason) turn.reason = end.reason;
  else delete turn.reason;
  if (end.model) turn.model = end.model;
  else delete turn.model;
  if (end.usage) turn.usage = end.usage;
  else delete turn.usage;
}

function insertByAt(list: RecordedTurn[], turn: RecordedTurn): void {
  let i = list.length;
  while (i > 0 && list[i - 1]!.at > turn.at) i--;
  if (i === list.length) list.push(turn);
  else list.splice(i, 0, turn);
}

function applyStart(state: RecordsState, start: TurnStartRow, incremental: boolean): void {
  const turn: RecordedTurn = { ...start };
  const pending = state.pendingEnds.get(turn.turn);
  if (pending) {
    state.pendingEnds.delete(turn.turn);
    applyEnd(turn, pending);
  }
  state.byTurn.set(turn.turn, turn);
  const { records } = state;
  if (records.since === undefined || turn.at < records.since) records.since = turn.at;
  let list = records.bySession.get(turn.session);
  if (!list) {
    list = [];
    records.bySession.set(turn.session, list);
  }
  if (incremental) {
    insertByAt(records.turns, turn);
    insertByAt(list, turn);
  } else {
    records.turns.push(turn);
    list.push(turn);
  }
}

function applyChunk(state: RecordsState, chunk: string, incremental: boolean): void {
  for (const line of chunk.split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if ('openedBy' in row) {
      applyStart(state, row as unknown as TurnStartRow, incremental);
    } else if ('how' in row) {
      const end = row as unknown as TurnEndRow;
      const existing = state.byTurn.get(end.turn);
      if (existing) applyEnd(existing, end);
      else state.pendingEnds.set(end.turn, end);
    } else if ('from' in row) {
      state.records.links.push(row as unknown as TurnLinkRow);
    }
  }
}

function canExtend(cached: RecordsState, files: readonly FileInfo[]): boolean {
  const byName = new Map(files.map(file => [file.name, file]));
  for (const [name, prev] of cached.files) {
    const curr = byName.get(name);
    if (!curr || curr.ino !== prev.ino || curr.size < prev.size) return false;
    if (curr.size === prev.size && curr.mtimeMs !== prev.mtimeMs) return false;
  }
  return true;
}

export function readTurnRecords(state: string): TurnRecords {
  const dir = join(state, 'turns');
  let names: string[];
  try {
    names = readdirSync(dir).filter(name => name.endsWith('.jsonl')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      recordsCache.delete(dir);
      return { turns: [], bySession: new Map(), links: [] };
    }
    throw error;
  }

  const files: FileInfo[] = names.map(name => {
    const path = join(dir, name);
    const info = statSync(path);
    return { name, path, size: info.size, mtimeMs: info.mtimeMs, ino: info.ino };
  });

  const cached = recordsCache.get(dir);
  if (cached && canExtend(cached, files)) {
    for (const file of files) {
      const prev = cached.files.get(file.name);
      if (prev && prev.size === file.size && prev.mtimeMs === file.mtimeMs) continue;
      const offset = prev?.size ?? 0;
      if (file.size > offset) applyChunk(cached, readSlice(file.path, offset, file.size), true);
      cached.files.set(file.name, file);
    }
    return cached.records;
  }

  const fresh: RecordsState = {
    files: new Map(),
    byTurn: new Map(),
    pendingEnds: new Map(),
    records: { turns: [], bySession: new Map(), links: [] },
  };
  for (const file of files) {
    if (file.size > 0) applyChunk(fresh, readSlice(file.path, 0, file.size), false);
    fresh.files.set(file.name, file);
  }
  fresh.records.turns.sort((a, b) => a.at - b.at);
  for (const list of fresh.records.bySession.values()) list.sort((a, b) => a.at - b.at);
  recordsCache.set(dir, fresh);
  return fresh.records;
}

function isExcludedSession(session: Session): boolean {
  return session.dispatch === 'step' || Boolean(session.kind || session.butler || session.taking) || editsDraft(session);
}

function isAgentRunChain(chain: SessionChain): boolean {
  const session = chain.tail ?? chain.head;
  if (session) {
    if (isExcludedSession(session)) return false;
    return Boolean(
      session.agent || session.startedBy || session.timer
      || chain.head?.startedBy || chain.head?.timer
      || chain.turns.some(turn => Boolean(turn.startedBy || turn.openedBy === 'timer')),
    );
  }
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
