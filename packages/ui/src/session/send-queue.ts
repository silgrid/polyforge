import { setPendingMessages } from '../kit/connection-status.ts';
import type { ImageAttachment } from '@polyforge/contract';
import type { PendingDraft } from './pending-send.ts';

/**
 * Each message keeps the request ID minted when it was sent, so the host runs it once however often it goes again (a
 * lost answer, a reload).
 * `delivered`: the host took a steer or follow-up; the runtime has not echoed it. `unknown`: its answer could not be
 * read.
 * `afterTurn`: it goes only once the session is idle.
 * `went`: it went once with its answer lost, and goes again the same way with the same request ID.
 */
export type SendKind = 'prompt' | 'steer' | 'followUp';
export type SendState = 'held' | 'sending' | 'delivered' | 'failed' | 'unknown';
export type QueuedMessage = {
  session: string;
  requestId: string;
  text: string;
  images: ImageAttachment[];
  editOf?: string;
  kind: SendKind;
  state: SendState;
  queuedAt: number;
  seq: number;
  afterTurn?: true;
  went?: SendKind;
  error?: string;
};

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const storageKey = 'polyforge.sendQueue.v2';
const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const kinds = new Set<unknown>(['prompt', 'steer', 'followUp']);
const states = new Set<unknown>(['held', 'sending', 'delivered', 'failed', 'unknown']);

function parse(value: unknown): QueuedMessage | undefined {
  if (typeof value !== 'object' || value === null) return;
  const { session, requestId, text, images, editOf, kind, state, queuedAt, seq, afterTurn, went, error } = value as Record<string, unknown>;
  if (!validId(session) || !validId(requestId) || typeof text !== 'string' || !Array.isArray(images) || !kinds.has(kind) ||
      !states.has(state) || (editOf !== undefined && !validId(editOf)) || typeof queuedAt !== 'number' ||
      typeof seq !== 'number' || (afterTurn !== undefined && afterTurn !== true) || (went !== undefined && !kinds.has(went)) ||
      (error !== undefined && typeof error !== 'string')) return;
  // A send cut off by the reload goes again with its request ID: the host runs it once.
  const now = state === 'sending' ? 'held' : state as SendState;
  return { session, requestId, text, images: images as ImageAttachment[], kind: kind as SendKind, state: now, queuedAt, seq,
    ...(editOf !== undefined && { editOf }), ...(afterTurn && { afterTurn }),
    ...(went !== undefined && { went: went as SendKind }),
    ...(error !== undefined && { error }) };
}

const waiting = (message: QueuedMessage) => message.state !== 'delivered';

/**
 * Kept in `storage` so a reload keeps it; a storage that cannot hold it (full, absent) leaves it in memory. `count`
 * hears how many wait to reach the host.
 */
export function createSendQueue(storage: Store | undefined, count: (pending: number) => void) {
  let messages: QueuedMessage[] = [];
  const listeners = new Set<() => void>();
  const reveals = new Set<(session: string) => void>();
  // By request ID, in memory only: an attachment's pictures are large, so they go with their message.
  const drafts = new Map<string, PendingDraft>();
  // By request ID, in memory only: one read back after a reload may have gone before, so it waits for the history.
  const directs = new Set<string>();
  // Request IDs this page held: what else the storage holds is another window's.
  const held = new Set<string>();
  let revealed: string | undefined;
  /** What the storage holds that this page never did. */
  function others(): QueuedMessage[] {
    try {
      const saved: unknown = JSON.parse(storage?.getItem(storageKey) ?? '[]');
      return (Array.isArray(saved) ? saved : []).flatMap(value => parse(value) ?? []).filter(item => !held.has(item.requestId));
    } catch { return []; /* an unreadable queue is an empty one */ }
  }
  for (const message of others()) {
    if (held.has(message.requestId)) continue;
    held.add(message.requestId);
    messages.push(message);
  }
  messages.sort((a, b) => a.seq - b.seq);

  // An empty queue leaves nothing in the browser.
  function save() {
    for (const { requestId } of messages) held.add(requestId);
    const kept = [...others(), ...messages];
    try {
      if (kept.length) storage?.setItem(storageKey, JSON.stringify(kept));
      else storage?.removeItem(storageKey);
    } catch { /* kept in memory only */ }
  }
  function changed() {
    save();
    count(messages.filter(waiting).length);
    for (const listener of [...listeners]) listener();
  }
  // Each change makes a new list, so a view reading it through useSyncExternalStore sees the change.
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
    all: () => [...messages],
    /** None after a reload. */
    draft: (requestId: string) => drafts.get(requestId),
    /** It goes at once, to the end of the conversation; false once it had to wait. */
    direct: (requestId: string) => directs.has(requestId),
    /** `first`: before the rest, for one sent before them that could not go. */
    add(message: Omit<QueuedMessage, 'seq' | 'queuedAt'>, first = false, draft?: PendingDraft, direct = false) {
      if (draft) drafts.set(message.requestId, draft);
      if (direct) directs.add(message.requestId);
      const order = messages.map(item => item.seq);
      const added = { ...message, queuedAt: Date.now(), seq: first ? Math.min(1, ...order) - 1 : Math.max(0, ...order) + 1 };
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
        return next as QueuedMessage;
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
    remove(session: string, requestId: string) {
      const left = messages.filter(item => item.session !== session || item.requestId !== requestId);
      if (left.length === messages.length) return;
      messages = left;
      drafts.delete(requestId);
      directs.delete(requestId);
      changed();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    count: () => messages.filter(waiting).length,
    /** The session's view may mount only after its tab opens: it takes the request then (takeReveal). */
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
    try { storage = globalThis.localStorage; } catch { /* storage denied: memory only */ }
    pageQueue = createSendQueue(storage, setPendingMessages);
    setPendingMessages(pageQueue.count());
  }
  return pageQueue;
}

export const revealSendQueue = () => sendQueue().reveal();
