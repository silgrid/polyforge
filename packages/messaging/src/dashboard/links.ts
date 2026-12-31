import {
  harnessLabel, OwnerLocalAddress,
  type AgentRun, type Harness, type LinkLetter, type LinkNode, type LinksReply, type LinkStart, type RunState,
} from '@polyforge/contract';
import { sessionIDOf, type LocalAddress, type Message } from '../mailbox/model.ts';

export type StoredLetter = { address: LocalAddress; message: Message };
export type SessionSummary = { title?: string; harness?: Harness; project?: string };

export type DashboardLinksInput = {
  runs: readonly AgentRun[];
  letters: readonly StoredLetter[];
  from: number;
  to: number;
  heir?: (session: string) => string;
  session?: (id: string) => SessionSummary | undefined;
  timerName?: (id: string) => string | undefined;
};

type Endpoint = { sid?: string; node: LinkNode };

function isLive(state?: RunState): boolean {
  return state === 'running' || state === 'awaiting' || state === 'background';
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

function copyRank(row: StoredLetter, heir: (id: string) => string): number {
  if (row.message.was) return 0;
  const sid = sessionIDOf(row.address);
  if (!sid) return 1;
  return heir(sid) === sid ? 3 : 2;
}

function dedupeLetters(letters: readonly StoredLetter[], heir: (id: string) => string): Message[] {
  const best = new Map<string, { rank: number; message: Message }>();
  for (const row of letters) {
    const rank = copyRank(row, heir);
    const known = best.get(row.message.id);
    if (!known || rank > known.rank) best.set(row.message.id, { rank, message: row.message });
  }
  return [...best.values()].map(entry => entry.message);
}

function isExcludedLetter(message: Message): boolean {
  if (message.notice || message.status === 'failed' || message.aihub !== undefined) return true;
  if (message.source === 'system' || message.source === 'step' || message.toStep) return true;
  if (message.toDispatch?.step !== undefined) return true;
  if (message.from === 'owner' || message.to === 'owner') return true;
  return String(message.from).endsWith('@aihub');
}

function targetNode(run: AgentRun): LinkNode {
  if (run.agent) return { id: `a:${run.agent.id}`, kind: 'agent', name: run.agent.name, harness: run.harness };
  return {
    id: `a:harness:${run.harness}`,
    kind: 'agent',
    name: `临时开的 ${harnessLabel(run.harness)}`,
    harness: run.harness,
  };
}

export function sessionDispatches(
  letters: readonly StoredLetter[],
  heir: (session: string) => string = id => id,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const message of dedupeLetters(letters, heir)) {
    if (message.notice || message.source === 'system' || message.status === 'failed' || message.task === undefined) continue;
    const rawTo = sessionIDOf(message.to);
    if (!rawTo) continue;
    const sid = heir(rawTo);
    counts.set(sid, (counts.get(sid) ?? 0) + 1);
  }
  return counts;
}

export function dashboardLinks(input: DashboardLinksInput): LinksReply {
  const heir = input.heir ?? (id => id);
  const unique = dedupeLetters(input.letters, heir);
  const taskPairs = new Set<string>();
  const nodes = new Map<string, LinkNode>();

  function addNode(node: LinkNode): void {
    const existing = nodes.get(node.id);
    if (!existing) nodes.set(node.id, node);
    else if (!existing.harness && node.harness) nodes.set(node.id, { ...existing, harness: node.harness });
  }

  function starterNode(run: AgentRun): LinkNode {
    if (run.by.kind === 'user') return { id: 'u:me', kind: 'person', name: '你' };
    if (run.by.kind === 'timer') {
      const id = run.by.timer ? `t:${run.by.timer}` : 't:timer';
      const name = (run.by.timer && input.timerName?.(run.by.timer)) || run.by.timer || '定时器';
      return { id, kind: 'timer', name };
    }
    const sid = heir(run.by.session);
    const info = input.session?.(sid);
    return {
      id: `s:${sid}`,
      kind: 'session',
      name: info?.title || run.by.title || sid,
      ...(info?.harness && { harness: info.harness }),
    };
  }

  function endpoint(raw: string, fallbackName: string | undefined, was?: Message['was']): Endpoint | undefined {
    const address = raw === OwnerLocalAddress && was ? was.address : raw;
    if (address === OwnerLocalAddress) return { node: { id: 'u:me', kind: 'person', name: '你' } };
    const rawSid = sessionIDOf(address);
    if (!rawSid) return undefined;
    const sid = heir(rawSid);
    const info = input.session?.(sid);
    const name = info?.title || (raw === OwnerLocalAddress ? was?.name : fallbackName) || '已删的会话';
    return { sid, node: { id: `s:${sid}`, kind: 'session', name, ...(info?.harness && { harness: info.harness }) } };
  }

  const starts: LinkStart[] = [];
  for (const run of [...input.runs].sort((a, b) => a.at - b.at)) {
    if (run.by.kind === 'session') taskPairs.add(pairKey(heir(run.by.session), heir(run.session)));
    if (run.at < input.from || run.at > input.to) continue;
    const from = starterNode(run);
    const to = targetNode(run);
    addNode(from);
    addNode(to);
    starts.push({
      from: from.id, to: to.id, session: heir(run.session), at: run.at,
      ...(run.project && { project: run.project }), ...(isLive(run.state) && { live: true as const }),
    });
  }

  const timed: { at: number; message: Message }[] = [];
  for (const message of unique) {
    if (message.task !== undefined) {
      const fromSid = sessionIDOf(String(message.from));
      const toSid = sessionIDOf(message.to);
      if (fromSid && toSid) taskPairs.add(pairKey(heir(fromSid), heir(toSid)));
      continue;
    }
    const at = Date.parse(message.at);
    if (!Number.isFinite(at) || at < input.from || at > input.to) continue;
    if (isExcludedLetter(message) || message.id.startsWith('result:')) continue;
    timed.push({ at, message });
  }
  timed.sort((a, b) => a.at - b.at);

  const letters: LinkLetter[] = [];
  for (const { at, message } of timed) {
    const from = endpoint(String(message.from), message.sender?.name);
    const to = endpoint(message.to, message.toName, message.was);
    if (!from || !to || from.node.id === to.node.id) continue;
    if (from.sid && to.sid && taskPairs.has(pairKey(from.sid, to.sid))) continue;
    const session = from.sid ?? to.sid;
    if (!session) continue;
    addNode(from.node);
    addNode(to.node);
    const project = from.sid ? input.session?.(from.sid)?.project : undefined;
    const wi = message.workItem ?? message.ref?.wi;
    letters.push({
      from: from.node.id, to: to.node.id, at, session,
      ...(project && { project }), ...(wi && { wi }),
    });
  }

  return { nodes: [...nodes.values()], starts, letters };
}
