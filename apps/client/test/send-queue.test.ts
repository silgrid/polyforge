// carries: apps/client/src/renderer/send-queue.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSendQueue } from '../src/renderer/send-queue.ts';
import type { QueuedMessage } from '../src/renderer/send-queue.ts';

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value); },
  };
}

const message = (session: string, requestId: string, queuedAt: number, extra: Partial<QueuedMessage> = {}): QueuedMessage =>
  ({ session, requestId, text: `to ${session}`, images: [], queuedAt, ...extra });

test('a queued message stays per session, in queue order, across a reload; its count reaches the connection bar', () => {
  const storage = memoryStorage();
  const counts: number[] = [];
  const queue = createSendQueue(storage, count => counts.push(count));
  queue.put(message('b', 'r-b', 2));
  queue.put(message('a', 'r-a', 1, { delivery: 'steer', editOf: undefined }));
  assert.deepEqual(queue.all().map(item => item.session), ['a', 'b']);
  assert.equal(queue.get('a')?.delivery, 'steer');
  // A reloaded page reads what was queued.
  const reloaded = createSendQueue(storage, () => undefined);
  assert.deepEqual(reloaded.all().map(item => [item.session, item.requestId]), [['a', 'r-a'], ['b', 'r-b']]);
  // One message per session: a new one replaces it; an unknown outcome keeps its request ID.
  queue.put(message('a', 'r-a', 1, { unknown: true }));
  assert.equal(queue.get('a')?.unknown, true);
  // Removing names the request: an older removal does not take a newer message.
  queue.remove('a', 'other');
  assert.ok(queue.get('a'));
  queue.remove('a', 'r-a');
  queue.remove('b');
  assert.deepEqual(queue.all(), []);
  assert.deepEqual(counts, [1, 2, 2, 1, 0]);
  assert.deepEqual(createSendQueue(storage, () => undefined).all(), []);
});

test('a storage that cannot keep the queue (full, absent or holding something else) leaves it in memory', () => {
  const full = { getItem: () => '{"not":"a queue"}', setItem: () => { throw new Error('QuotaExceededError'); } };
  const queue = createSendQueue(full, () => undefined);
  assert.deepEqual(queue.all(), []);
  queue.put(message('a', 'r-a', 1));
  assert.equal(queue.get('a')?.requestId, 'r-a');
  const none = createSendQueue(undefined, () => undefined);
  none.put(message('a', 'r-a', 1));
  assert.equal(none.all().length, 1);
  // Entries that are not messages are dropped on reading.
  const storage = memoryStorage();
  storage.items.set('polyforge.sendQueue.v1', JSON.stringify([message('a', 'r-a', 1), { session: 'b' }, 'x', message('c', 'bad id!', 3)]));
  assert.deepEqual(createSendQueue(storage, () => undefined).all().map(item => item.session), ['a']);
});

test('listeners hear every change', () => {
  const queue = createSendQueue(memoryStorage(), () => undefined);
  let heard = 0;
  const stop = queue.subscribe(() => { heard++; });
  queue.put(message('a', 'r-a', 1));
  queue.remove('a');
  stop();
  queue.put(message('a', 'r-a', 1));
  assert.equal(heard, 2);
});

test('a message queued for a turn\'s end keeps that mark across a reload; a mark of another shape is not read', { timeout: 5_000 }, () => {
  const storage = memoryStorage();
  createSendQueue(storage, () => undefined).put(message('a', 'r-a', 1, { afterTurn: true }));
  assert.equal(createSendQueue(storage, () => undefined).get('a')?.afterTurn, true);
  storage.setItem('polyforge.sendQueue.v1', JSON.stringify([{ ...message('a', 'r-a', 1), afterTurn: 'yes' }]));
  assert.equal(createSendQueue(storage, () => undefined).get('a'), undefined);
});
