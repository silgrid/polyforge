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
  listenerName?: (id: string) => string | undefined;
};

type Endpoint = { sid?: string; node: LinkNode };

function isLive(state?: RunState): boolean {
  return state === 'running' || state === 'awaiting' || state === 'background';
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

function dedupeLetters(letters: readonly StoredLetter[]): Message[] {
  const seen = new Set<string>();
  const unique: Message[] = [];
  for (const { message } of letters) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    unique.push(message);
  }
  return unique;
}

function isExcludedLetter(message: Message): boolean {
  if (message.notice || message.status === 'failed' || message.aihub !== undefined) return true;
  if (message.source === 'system' || message.source === 'step' || message.toStep) return true;
  return message.toDispatch?.step !== undefined;
}

function targetNode(run: AgentRun): LinkNode {
  if (run.agent) {
    return {
      id: `a:${run.agent.id}`,
      kind: 'agent',
      name: run.agent.name,
      harness: run.harness,
    };
  }
  return {
    id: `a:harness:${run.harness}`,
    kind: 'agent',
    name: `临时开的 ${harnessLabel(run.harness)}`,
    harness: run.harness,
  };
}

export function sessionDispatchLetters(
  letters: readonly StoredLetter[],
  heir: (session: string) => string = id => id,
): Map<string, Message[]> {
  const byTarget = new Map<string, Message[]>();
  for (const message of dedupeLetters(letters)) {
    if (message.task === undefined) continue;
    if (message.notice || message.source === 'system' || message.status === 'failed') continue;
    const rawTo = sessionIDOf(message.to);
    if (!rawTo) continue;
    const sid = heir(rawTo);
    const list = byTarget.get(sid) ?? [];
    list.push(message);
    byTarget.set(sid, list);
  }
  for (const list of byTarget.values()) {
    list.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
  return byTarget;
}

export function sessionDispatches(
  letters: readonly StoredLetter[],
  heir: (session: string) => string = id => id,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [sid, list] of sessionDispatchLetters(letters, heir)) {
    counts.set(sid, list.length);
  }
  return counts;
}

export function dashboardLinks(input: DashboardLinksInput): LinksReply {
  const heir = input.heir ?? (id => id);
  const unique = dedupeLetters(input.letters);
  const taskPairs = new Set<string>();
  const nodes = new Map<string, LinkNode>();

  function addNode(node: LinkNode): void {
    if (!nodes.has(node.id)) nodes.set(node.id, node);
  }

  function sessionNode(sid: string, fallback: string): LinkNode {
    const info = input.session?.(sid);
    return {
      id: `s:${sid}`,
      kind: 'session',
      name: info?.title || fallback,
      ...(info?.harness && { harness: info.harness }),
    };
  }

  function starterNode(run: AgentRun): LinkNode {
    if (run.by.kind === 'user') return { id: 'p:me', kind: 'person', name: '你' };
    if (run.by.kind === 'timer') {
      const timer = run.by.timer;
      const id = timer ? `t:${timer}` : 't:timer';
      const name = (timer && input.timerName?.(timer)) || timer || '定时器';
      return { id, kind: 'timer', name };
    }
    if (run.by.kind === 'event') {
      const listener = run.by.listener;
      const id = listener ? `e:${listener}` : 'e:event';
      const name = (listener && input.listenerName?.(listener)) || '事件';
      return { id, kind: 'event', name };
    }
    const sid = heir(run.by.session);
    return sessionNode(sid, run.by.title || sid);
  }

  function endpoint(raw: string, fallbackName: string | undefined, was?: Message['was']): Endpoint | undefined {
    const redirected = raw === OwnerLocalAddress && was !== undefined;
    const address = redirected ? was.address : raw;
    if (address === OwnerLocalAddress) return { node: { id: 'p:me', kind: 'person', name: '你' } };
    const rawSid = sessionIDOf(address);
    if (!rawSid) return undefined;
    const sid = heir(rawSid);
    const fallback = (redirected ? was.name : fallbackName) || '已删的会话';
    return { sid, node: sessionNode(sid, fallback) };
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
      from: from.id,
      to: to.id,
      session: heir(run.session),
      at: run.at,
      ...(run.project && { project: run.project }),
      ...(isLive(run.state) && { live: true as const }),
    });
  }

  for (const message of unique) {
    if (message.task === undefined) continue;
    const fromSid = sessionIDOf(String(message.from));
    const toSid = sessionIDOf(message.to);
    if (fromSid && toSid) taskPairs.add(pairKey(heir(fromSid), heir(toSid)));
  }

  const letters: LinkLetter[] = [];
  for (const message of unique) {
    if (message.task !== undefined || isExcludedLetter(message)) continue;
    const at = Date.parse(message.at);
    if (at < input.from || at > input.to) continue;
    const from = endpoint(String(message.from), message.sender?.name);
    const to = endpoint(message.to, message.toName, message.was);
    if (!from || !to || from.node.id === to.node.id) continue;
    if (from.sid && to.sid && taskPairs.has(pairKey(from.sid, to.sid))) continue;
    const session = (from.sid ?? to.sid)!;
    addNode(from.node);
    addNode(to.node);
    const project = from.sid ? input.session?.(from.sid)?.project : undefined;
    const wi = message.workItem ?? message.ref?.wi;
    letters.push({
      from: from.node.id,
      to: to.node.id,
      at,
      session,
      ...(project && { project }),
      ...(wi && { wi }),
    });
  }

  letters.sort((a, b) => a.at - b.at);
  return {
    nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
    starts,
    letters,
  };
}
