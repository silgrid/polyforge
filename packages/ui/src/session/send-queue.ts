import { setPendingMessages } from '../kit/connection-status.ts';
import type { ImageAttachment } from '@polyforge/contract';
import type { PendingDraft } from './pending-send.ts';

/**
 * A session's messages waiting to be taken in, in the order the user sent them (SessionView.tsx sends them one at a
 * time, each only after the ones before it reached the host). Each keeps the request ID minted when it was sent, so the
 * host runs it once however often it goes again (a lost answer, a reload).
 * - `kind`: how it was sent — a message while idle, a steer or a follow-up while a turn ran.
 * - `state`: `held` (not sent yet: offline, waiting for the turn's end or for the one before), `sending`, `delivered`
 *   (the host took a steer or follow-up; the runtime has not echoed it), `failed` (refused, `error` says why) or
 *   `unknown` (its answer could not be read).
 * - `afterTurn`: it goes only once the session is idle (refused into the running turn, or a Claude follow-up).
 * - `went`: how it goes, or went once with its answer lost: it goes again so, with the same request ID.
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

/** How many wait to reach the host: the connection bar's 「N 条待发送」. */
const waiting = (message: QueuedMessage) => message.state !== 'delivered';

/**
 * The page's queue, every session's, kept in `storage` so a reload keeps it; a storage that cannot hold it (full,
 * absent) leaves it in memory. `count` hears how many wait to reach the host.
 */
export function createSendQueue(storage: Store | undefined, count: (pending: number) => void) {
  let messages: QueuedMessage[] = [];
  const listeners = new Set<() => void>();
  const reveals = new Set<(session: string) => void>();
  // By request ID, in memory only: an attachment's pictures are large, so they go with their message.
  const drafts = new Map<string, PendingDraft>();
  let revealed: string | undefined;
  try {
    const saved: unknown = JSON.parse(storage?.getItem(storageKey) ?? '[]');
    for (const value of Array.isArray(saved) ? saved : []) {
      const message = parse(value);
      if (message && !messages.some(item => item.requestId === message.requestId)) messages.push(message);
    }
  } catch { /* an unreadable queue is an empty one */ }
  messages.sort((a, b) => a.seq - b.seq);

  // An empty queue leaves nothing in the browser: the host keeps the page's state, not its storage.
  function save() {
    try {
      if (messages.length) storage?.setItem(storageKey, JSON.stringify(messages));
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
    /** The session's messages, in the order they were sent. */
    list,
    /** Every message, in the order they were sent. */
    all: () => [...messages],
    /** What the composer held for the message, for 编辑: its attachments, sessions and memory reference; none after a reload. */
    draft: (requestId: string) => drafts.get(requestId),
    /** Adds a message at the end of the order; `first`, before the rest: one sent before them that could not go. */
    add(message: Omit<QueuedMessage, 'seq' | 'queuedAt'>, first = false, draft?: PendingDraft) {
      if (draft) drafts.set(message.requestId, draft);
      const order = messages.map(item => item.seq);
      const added = { ...message, queuedAt: Date.now(), seq: first ? Math.min(1, ...order) - 1 : Math.max(0, ...order) + 1 };
      messages = first ? [added, ...messages] : [...messages, added];
      changed();
    },
    /** Changes message `requestId` of `session` in place (a new request ID included); no such message, nothing. */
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
      changed();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** How many wait to reach the host, for the connection bar at start. */
    count: () => messages.filter(waiting).length,
    /**
     * Brings the oldest waiting message's session and list into view (the connection bar's count). The session's view
     * may mount only after its tab opens: it takes the request then (takeReveal).
     */
    reveal() {
      const first = messages.find(waiting) ?? messages[0];
      if (!first) return;
      revealed = first.session;
      for (const listener of [...reveals]) listener(first.session);
    },
    /** Whether a reveal of `session` waits for its view; taking it clears it. */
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
/** The page's own queue, in its localStorage. */
export function sendQueue(): SendQueue {
  if (!pageQueue) {
    let storage: Store | undefined;
    try { storage = globalThis.localStorage; } catch { /* storage denied: memory only */ }
    pageQueue = createSendQueue(storage, setPendingMessages);
    setPendingMessages(pageQueue.count());
  }
  return pageQueue;
}

/** The connection bar's count: shows the session whose message waits longest, its list in view. */
export const revealSendQueue = () => sendQueue().reveal();
