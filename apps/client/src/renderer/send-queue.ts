import { setPendingMessages } from '../shared/connection-status.ts';
import type { DeliveryMode, ImageAttachment } from '../shared/contract.ts';

/**
 * A message the page could not send because the connection to the host is down: it goes once the session view
 * reconnects (SessionView.tsx), with its own request ID, so the host runs it once even when it is sent again.
 * `unknown`: it went once and its answer never came (AnswerLost); it goes again with the same request ID.
 * `afterTurn`: the runtime refused it during a turn it started by itself (TurnRefused); it goes as the next prompt once
 * the session is idle, under a request ID of its own minted when it was queued, so a reload or a lost answer sends it once.
 */
export type QueuedMessage = {
  session: string;
  requestId: string;
  text: string;
  images: ImageAttachment[];
  delivery?: DeliveryMode;
  editOf?: string;
  queuedAt: number;
  unknown?: true;
  afterTurn?: true;
};

type Store = Pick<Storage, 'getItem' | 'setItem'>;

const storageKey = 'polyforge.sendQueue.v1';
const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

function parse(value: unknown): QueuedMessage | undefined {
  if (typeof value !== 'object' || value === null) return;
  const item = value as Record<string, unknown>;
  const { session, requestId, text, images, delivery, editOf, queuedAt, unknown, afterTurn } = item;
  if (!validId(session) || !validId(requestId) || typeof text !== 'string' || !Array.isArray(images) ||
      (delivery !== undefined && delivery !== 'steer' && delivery !== 'followUp') || (editOf !== undefined && !validId(editOf)) ||
      typeof queuedAt !== 'number' || (unknown !== undefined && unknown !== true) || (afterTurn !== undefined && afterTurn !== true)) return;
  return { session, requestId, text, images: images as ImageAttachment[], queuedAt,
    ...(delivery !== undefined && { delivery }), ...(editOf !== undefined && { editOf }), ...(unknown && { unknown }), ...(afterTurn && { afterTurn }) };
}

/**
 * The page's queue: one message per session (its composer holds it until it is sent or cancelled), kept in `storage`
 * so a reload keeps it; a storage that cannot hold it (full, absent) leaves it in memory. `count` hears how many wait.
 */
export function createSendQueue(storage: Store | undefined, count: (pending: number) => void) {
  const messages = new Map<string, QueuedMessage>();
  const listeners = new Set<() => void>();
  try {
    const saved: unknown = JSON.parse(storage?.getItem(storageKey) ?? '[]');
    for (const value of Array.isArray(saved) ? saved : []) {
      const message = parse(value);
      if (message) messages.set(message.session, message);
    }
  } catch { /* an unreadable queue is an empty one */ }

  function changed() {
    try { storage?.setItem(storageKey, JSON.stringify([...messages.values()])); } catch { /* kept in memory only */ }
    count(messages.size);
    for (const listener of [...listeners]) listener();
  }

  return {
    get: (session: string) => messages.get(session),
    /** Every queued message, oldest first. */
    all: () => [...messages.values()].sort((a, b) => a.queuedAt - b.queuedAt),
    put(message: QueuedMessage) {
      messages.set(message.session, message);
      changed();
    },
    /** Removes the session's message; with `requestId`, only that one (a newer message stays). */
    remove(session: string, requestId?: string) {
      const message = messages.get(session);
      if (!message || (requestId !== undefined && message.requestId !== requestId)) return;
      messages.delete(session);
      changed();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** How many wait, for the connection bar at start. */
    count: () => messages.size,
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
