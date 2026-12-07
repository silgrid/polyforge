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
    removeItem: (key: string) => { items.delete(key); },
  };
}

const message = (session: string, requestId: string, extra: Partial<QueuedMessage> = {}): Omit<QueuedMessage, 'seq' | 'queuedAt'> =>
  ({ session, requestId, text: `to ${session}`, images: [], kind: 'prompt', state: 'held', ...extra });

test('a session keeps its messages in the order sent, across a reload; the count is what has not reached the host', { timeout: 5_000 }, () => {
  const storage = memoryStorage();
  const counts: number[] = [];
  const queue = createSendQueue(storage, count => counts.push(count));
  queue.add(message('a', 'r-1'));
  queue.add(message('b', 'r-2'));
  queue.add(message('a', 'r-3', { kind: 'steer' }));
  assert.deepEqual(queue.list('a').map(item => item.requestId), ['r-1', 'r-3']);
  assert.equal(queue.list('a'), queue.list('a'), 'unchanged, the same list');
  queue.update('a', 'r-3', { state: 'delivered' });
  const reloaded = createSendQueue(storage, () => undefined);
  assert.deepEqual(reloaded.all().map(item => [item.session, item.requestId, item.state]),
    [['a', 'r-1', 'held'], ['b', 'r-2', 'held'], ['a', 'r-3', 'delivered']]);
  assert.equal(reloaded.count(), 2);
  queue.remove('a', 'r-1');
  queue.remove('a', 'nope');
  assert.deepEqual(counts, [1, 2, 3, 2, 1]);
  // Empty, it leaves nothing in the browser's storage.
  queue.remove('b', 'r-2');
  queue.remove('a', 'r-3');
  assert.equal(storage.items.has('polyforge.sendQueue.v2'), false);
});

test('a send cut off by a reload goes again with its request ID; a new request ID replaces the old in place', { timeout: 5_000 }, () => {
  const storage = memoryStorage();
  const queue = createSendQueue(storage, () => undefined);
  queue.add(message('a', 'r-1', { kind: 'steer' }));
  queue.add(message('a', 'r-2'));
  queue.update('a', 'r-1', { state: 'sending' });
  const [first] = createSendQueue(storage, () => undefined).list('a');
  assert.deepEqual([first.state, first.went], ['held', 'steer']);
  queue.update('a', 'r-1', { requestId: 'r-9', state: 'held', went: undefined });
  assert.deepEqual(queue.list('a').map(item => [item.requestId, item.went]), [['r-9', undefined], ['r-2', undefined]]);
});

test('the one-per-session queue of key v1 is read once into this one, then removed', { timeout: 5_000 }, () => {
  const storage = memoryStorage();
  storage.items.set('polyforge.sendQueue.v1', JSON.stringify([
    { session: 'a', requestId: 'old-1', text: '断网时写的', images: [], queuedAt: 1, delivery: 'steer', unknown: true },
    { session: 'b', requestId: 'old-2', text: '等这一轮', images: [], queuedAt: 2, afterTurn: true },
    { session: 'c', requestId: 'bad id!', text: 'x', images: [], queuedAt: 3 }]));
  const queue = createSendQueue(storage, () => undefined);
  assert.deepEqual(queue.all().map(item => [item.requestId, item.kind, item.state, item.went, item.afterTurn]),
    [['old-1', 'steer', 'held', 'steer', undefined], ['old-2', 'prompt', 'held', undefined, true]]);
  assert.equal(storage.items.has('polyforge.sendQueue.v1'), false);
  assert.equal(createSendQueue(storage, () => undefined).all().length, 2);
});

test('a storage that cannot keep the queue (full, absent or holding something else) leaves it in memory', { timeout: 5_000 }, () => {
  const full = { getItem: () => '{"not":"a queue"}', setItem: () => { throw new Error('QuotaExceededError'); }, removeItem: () => undefined };
  const queue = createSendQueue(full, () => undefined);
  assert.deepEqual(queue.all(), []);
  queue.add(message('a', 'r-a'));
  assert.equal(queue.list('a')[0]?.requestId, 'r-a');
  const none = createSendQueue(undefined, () => undefined);
  none.add(message('a', 'r-a'));
  assert.equal(none.all().length, 1);
  // Entries that are not messages are dropped on reading.
  const storage = memoryStorage();
  storage.items.set('polyforge.sendQueue.v2', JSON.stringify([{ ...message('a', 'r-a'), seq: 1, queuedAt: 1 }, { session: 'b' }, 'x',
    { ...message('c', 'r-c', { state: 'odd' as never }), seq: 2, queuedAt: 2 }]));
  assert.deepEqual(createSendQueue(storage, () => undefined).all().map(item => item.session), ['a']);
});

test('listeners hear every change; a reveal names the session whose message waits longest, once taken', { timeout: 5_000 }, () => {
  const queue = createSendQueue(memoryStorage(), () => undefined);
  let heard = 0;
  const stop = queue.subscribe(() => { heard++; });
  queue.add(message('a', 'r-a', { state: 'delivered' }));
  queue.add(message('b', 'r-b'));
  stop();
  queue.remove('a', 'r-a');
  assert.equal(heard, 2);
  const revealed: string[] = [];
  queue.onReveal(session => revealed.push(session));
  queue.reveal();
  assert.deepEqual(revealed, ['b']);
  assert.equal(queue.takeReveal('a'), false);
  assert.equal(queue.takeReveal('b'), true);
  assert.equal(queue.takeReveal('b'), false);
});
