import { setPendingMessages } from '../kit/connection-status.ts';
import { isCandidateHarness } from '@polyforge/contract';
import type { Harness, ImageAttachment, Session } from '@polyforge/contract';
import type { PendingDraft } from './pending-send.ts';

/** A message keeps its request ID however often it goes, so the host runs it once. */
export type SendKind = 'prompt' | 'steer' | 'followUp';
export type SendState = 'held' | 'sending' | 'delivered' | 'failed' | 'unknown';
export type QueuedMessage = {
  session: string;
  runKey?: string;
  transferred?: true;
  requestId: string;
  text: string;
  images: ImageAttachment[];
  editOf?: string;
  kind: SendKind;
  state: SendState;
  queuedAt: number;
  seq: number;
  afterTurn?: true;
  asked?: number;
  went?: SendKind;
  error?: string;
  harness?: Harness;
  stops?: string[];
};

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const storageKey = 'polyforge.sendQueue.v2';
const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const kinds = new Set<unknown>(['prompt', 'steer', 'followUp']);
const states = new Set<unknown>(['held', 'sending', 'delivered', 'failed', 'unknown']);

function parse(value: unknown): QueuedMessage | undefined {
  if (typeof value !== 'object' || value === null) return;
  const { session, runKey, transferred, requestId, text, images, editOf, kind, state, queuedAt, seq, afterTurn, asked, went, error, harness, stops } = value as Record<string, unknown>;
  if (!validId(session) || !validId(requestId) || typeof text !== 'string' || !Array.isArray(images) || !kinds.has(kind) ||
      !states.has(state) || (editOf !== undefined && !validId(editOf)) || typeof queuedAt !== 'number' ||
      typeof seq !== 'number' || (afterTurn !== undefined && afterTurn !== true) || (went !== undefined && !kinds.has(went)) ||
      (error !== undefined && typeof error !== 'string')) return;
  const now = state === 'sending' ? 'held' : state as SendState;
  return { session, requestId, text, images: images as ImageAttachment[], kind: kind as SendKind, state: now, queuedAt, seq,
    ...(typeof runKey === 'string' && { runKey }), ...(transferred === true && { transferred }),
    ...(editOf !== undefined && { editOf }), ...(afterTurn && { afterTurn }), ...(typeof asked === 'number' && { asked }),
    ...(went !== undefined && { went: went as SendKind }),
    ...(error !== undefined && { error }), ...(isCandidateHarness(harness) && { harness, ...(Array.isArray(stops) && { stops }) }) };
}

const waiting = (message: QueuedMessage) => message.state !== 'delivered';

export const runQueueKey = (host: string, { hub, project, wi }: NonNullable<Session['run']>) => JSON.stringify([host, hub, project, wi]);

export function createSendQueue(storage: Store | undefined, count: (pending: number) => void) {
  let messages: QueuedMessage[] = [];
  const listeners = new Set<() => void>();
  const reveals = new Set<(session: string) => void>();
  const drafts = new Map<string, PendingDraft>();
  const runs = new Map<string, string>();
  const handovers = new Map<string, string>();
  const directs = new Set<string>();
  const held = new Set<string>();
  let revealed: string | undefined;
  let stored = true;
  function read(): QueuedMessage[] {
    try {
      const saved: unknown = JSON.parse(storage?.getItem(storageKey) ?? '[]');
      return (Array.isArray(saved) ? saved : []).flatMap(value => parse(value) ?? []);
    } catch { return []; }
  }
  function write(rows: QueuedMessage[]): boolean {
    try {
      if (rows.length) storage?.setItem(storageKey, JSON.stringify(rows));
      else storage?.removeItem(storageKey);
      return storage !== undefined;
    } catch { return false; }
  }
  for (const message of read()) {
    if (held.has(message.requestId)) continue;
    held.add(message.requestId);
    messages.push(message);
  }
  messages.sort((a, b) => a.seq - b.seq);

  function save() {
    for (const { requestId } of messages) held.add(requestId);
    const saved = read(), kept = [...saved.filter(item => !held.has(item.requestId)), ...messages], left = kept.filter(waiting);
    stored = write(kept) || write(left);
    if (!stored) write(left.filter(({ requestId }) => saved.some(item => item.requestId === requestId)));
  }
  function changed() {
    save();
    count(messages.filter(waiting).length);
    for (const listener of [...listeners]) listener();
  }
  function transfer(item: QueuedMessage, to: string, sameConversation: boolean): QueuedMessage {
    const { editOf, afterTurn, went, harness, stops, ...kept } = item;
    if (item.runKey) kept.transferred = true;
    if (sameConversation && harness && went) return { ...kept, session: to, went, harness };
    return went || item.state === 'unknown' ? { ...kept, session: to, state: 'unknown', error: sameConversation ? '换 Harness 时没收到结果，先看上面有没有这条'
      : '换会话时没收到结果，先看原来的会话里有没有这条' } : { ...kept, session: to };
  }
  const views = new Map<string, QueuedMessage[]>();
  function list(session: string) {
    const now = messages.filter(item => item.session === session);
    const before = views.get(session);
    if (before && before.length === now.length && before.every((item, index) => item === now[index])) return before;
    views.set(session, now);
    return now;
  }

  return {
    list,
    identify(session: string, runKey: string) { runs.set(session, runKey); },
    all: () => [...messages],
    draft: (requestId: string) => drafts.get(requestId),
    handedOver: (requestId: string) => handovers.has(requestId),
    direct: (requestId: string) => directs.has(requestId),
    add(message: Omit<QueuedMessage, 'seq' | 'queuedAt'>, first = false, draft?: PendingDraft, direct = false) {
      if (draft) drafts.set(message.requestId, draft);
      if (direct) directs.add(message.requestId);
      const order = messages.map(item => item.seq);
      const runKey = runs.get(message.session);
      const added = { ...message, ...(runKey && { runKey }), queuedAt: Date.now(), seq: first ? Math.min(1, ...order) - 1 : Math.max(0, ...order) + 1 };
      messages = first ? [added, ...messages] : [...messages, added];
      changed();
    },
    update(session: string, requestId: string, change: Partial<Omit<QueuedMessage, 'session' | 'seq'>>) {
      let found = false;
      messages = messages.map(item => {
        if (item.session !== session || item.requestId !== requestId) return item;
        found = true;
        const next: Record<string, unknown> = { ...item, ...change };
        for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
        const to = handovers.get(requestId);
        if (!to || next.state === 'sending') return next as QueuedMessage;
        handovers.delete(requestId);
        return next.state === 'delivered' ? next as QueuedMessage : transfer(next as QueuedMessage, to, false);
      });
      if (!found) return;
      if (change.state === 'held') directs.delete(requestId);
      const draft = drafts.get(requestId);
      if (draft && change.requestId) {
        drafts.delete(requestId);
        drafts.set(change.requestId, draft);
      }
      changed();
    },
    /** What did not go waits for the session that took over, as a message of its own. One the old session may have had is not sent again by itself. */
    follow(from: string, to: string, sameConversation = false) {
      for (const item of messages) {
        if (item.runKey && item.state === 'sending' && (handovers.get(item.requestId) ?? item.session) === from) handovers.set(item.requestId, to);
      }
      const left = messages.filter(item => item.session === from && item.state !== 'sending' && item.state !== 'delivered');
      if (!left.length) return;
      messages = messages.map(item => {
        if (!left.includes(item)) return item;
        return transfer(item, to, sameConversation);
      });
      changed();
    },
    remove(session: string, requestId: string) {
      const left = messages.filter(item => item.session !== session || item.requestId !== requestId);
      if (left.length === messages.length) return;
      messages = left;
      drafts.delete(requestId);
      handovers.delete(requestId);
      directs.delete(requestId);
      changed();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    count: () => messages.filter(waiting).length,
    unsaved: () => !stored && messages.some(waiting),
    reveal() {
      const first = messages.find(waiting) ?? messages[0];
      if (!first) return;
      revealed = first.session;
      for (const listener of [...reveals]) listener(first.session);
    },
    takeReveal(session: string) {
      if (revealed !== session) return false;
      revealed = undefined;
      return true;
    },
    onReveal(listener: (session: string) => void) {
      reveals.add(listener);
      return () => { reveals.delete(listener); };
    },
  };
}

export type SendQueue = ReturnType<typeof createSendQueue>;

let pageQueue: SendQueue | undefined;
export function sendQueue(): SendQueue {
  if (!pageQueue) {
    let storage: Store | undefined;
    try { storage = globalThis.localStorage; } catch {}
    pageQueue = createSendQueue(storage, setPendingMessages);
    setPendingMessages(pageQueue.count());
  }
  return pageQueue;
}

export const revealSendQueue = () => sendQueue().reveal();
