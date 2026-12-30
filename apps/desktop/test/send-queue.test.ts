// carries: packages/ui/src/session/send-queue.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSendQueue } from '@polyforge/ui/session/model';
import type { QueuedMessage } from '@polyforge/ui/session/model';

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
  queue.remove('b', 'r-2');
  queue.remove('a', 'r-3');
  assert.equal(storage.items.has('polyforge.sendQueue.v2'), false);
});

test('a message put back first goes before the ones queued while it was on its way, across a reload', { timeout: 5_000 }, () => {
  const storage = memoryStorage();
  const queue = createSendQueue(storage, () => undefined);
  queue.add(message('b', 'r-1'));
  queue.add(message('a', 'r-3'));
  queue.add(message('a', 'r-2'), true);
  queue.add(message('a', 'r-4'));
  for (const each of [queue, createSendQueue(storage, () => undefined)]) {
    assert.deepEqual(each.list('a').map(item => item.requestId), ['r-2', 'r-3', 'r-4']);
  }
});

test('two windows share one storage: what one sends and removes leaves the other\'s waiting messages in it', { timeout: 5_000 }, () => {
  const storage = memoryStorage();
  const stored = () => createSendQueue(storage, () => undefined).all().map(item => item.requestId);
  const other = createSendQueue(storage, () => undefined);
  const queue = createSendQueue(storage, () => undefined);
  queue.add(message('a', 'r-1'));
  other.add(message('b', 'r-2'));
  assert.deepEqual(stored().sort(), ['r-1', 'r-2']);
  other.remove('b', 'r-2');
  assert.deepEqual(stored(), ['r-1']);
  queue.update('a', 'r-1', { requestId: 'r-3' });
  assert.deepEqual(stored(), ['r-3'], 'a new request ID replaces its own');
  queue.remove('a', 'r-3');
  assert.equal(storage.items.has('polyforge.sendQueue.v2'), false);
});

test('a send cut off by a reload goes again with its request ID; a new request ID replaces the old in place', { timeout: 5_000 }, () => {
  const storage = memoryStorage();
  const queue = createSendQueue(storage, () => undefined);
  queue.add(message('a', 'r-1', { kind: 'steer' }));
  queue.add(message('a', 'r-2'));
  queue.update('a', 'r-1', { state: 'sending', went: 'steer' });
  const [first] = createSendQueue(storage, () => undefined).list('a');
  assert.deepEqual([first.state, first.went], ['held', 'steer']);
  queue.update('a', 'r-1', { requestId: 'r-9', state: 'held', went: undefined });
  assert.deepEqual(queue.list('a').map(item => [item.requestId, item.went]), [['r-9', undefined], ['r-2', undefined]]);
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

test('what the composer held goes with its message: removed with it, moved to its new request ID, never stored', { timeout: 5_000 }, () => {
  const storage = memoryStorage();
  const queue = createSendQueue(storage, () => undefined);
  const draft = { draft: '草稿原文', attachments: [], references: [] };
  queue.add(message('a', 'r-1'), false, draft);
  assert.equal(queue.draft('r-1'), draft);
  assert.equal(storage.items.get('polyforge.sendQueue.v2')!.includes('草稿原文'), false);
  queue.update('a', 'r-1', { requestId: 'r-2' });
  assert.deepEqual([queue.draft('r-1'), queue.draft('r-2')], [undefined, draft]);
  queue.remove('a', 'r-2');
  assert.equal(queue.draft('r-2'), undefined);
});

test('a message that goes at once is marked so until it waits again or leaves; a reload forgets the mark', { timeout: 5_000 }, () => {
  const storage = memoryStorage();
  const queue = createSendQueue(storage, () => undefined);
  for (const id of ['r-1', 'r-2']) queue.add(message('a', id), false, undefined, true);
  queue.update('a', 'r-1', { state: 'sending' });
  assert.equal(queue.direct('r-1'), true);
  assert.equal(createSendQueue(storage, () => undefined).direct('r-1'), false);
  queue.update('a', 'r-1', { state: 'held' });
  queue.remove('a', 'r-2');
  assert.deepEqual([queue.direct('r-1'), queue.direct('r-2')], [false, false]);
});

test('what did not go follows into the session that took over; one the old session may have had is left to the user', { timeout: 5_000 }, () => {
  const storage = memoryStorage(), queue = createSendQueue(storage, () => undefined);
  queue.add(message('old', 'r-1', { afterTurn: true, editOf: 'u-1' }));
  queue.add(message('old', 'r-2', { went: 'steer' }));
  queue.add(message('old', 'r-3', { state: 'failed', error: '拒绝' }));
  queue.add(message('old', 'r-4', { state: 'delivered' }));
  queue.add(message('old', 'r-5', { state: 'sending' }));
  queue.add(message('other', 'r-6'));
  queue.follow('old', 'new');
  const unsure = { state: 'unknown', error: '换会话时没收到结果，先看原来的会话里有没有这条' } as const;
  const moved = (list: QueuedMessage[]) => list.map(({ seq, queuedAt, ...item }) => item);
  const expected = [message('new', 'r-1', { text: 'to old' }), message('new', 'r-2', { ...unsure, text: 'to old' }), message('new', 'r-3', { text: 'to old', state: 'failed', error: '拒绝' })];
  assert.deepEqual(moved(queue.list('new')), expected);
  assert.deepEqual(moved(createSendQueue(storage, () => undefined).list('new')), expected);
  assert.deepEqual(queue.list('old').map(item => item.requestId), ['r-4', 'r-5']);
  assert.deepEqual(queue.list('other').map(item => item.requestId), ['r-6']);
});

test('words that change the harness keep their request ID into the next stretch once they went; what waited behind them goes as plain words', { timeout: 5_000 }, () => {
  const storage = memoryStorage();
  const queue = createSendQueue(storage, () => undefined);
  queue.add(message('a', 'r-1', { harness: 'codex', stops: ['b1'], went: 'prompt' }));
  queue.add(message('a', 'r-2', { harness: 'pi' }));
  queue.add(message('a', 'r-3', { went: 'prompt' }));
  const facts = (from: ReturnType<typeof createSendQueue>, session: string) => from.list(session).map(({ requestId, harness, stops, went, state }) => [requestId, harness, stops, went, state]);
  assert.deepEqual(facts(createSendQueue(storage, () => undefined), 'a')[0], ['r-1', 'codex', ['b1'], 'prompt', 'held'], 'across a reload');
  queue.follow('a', 'b', true);
  assert.deepEqual(facts(queue, 'b'), [['r-1', 'codex', undefined, 'prompt', 'held'], ['r-2', undefined, undefined, undefined, 'held'], ['r-3', undefined, undefined, undefined, 'unknown']]);
  assert.match(queue.list('b')[2]!.error!, /^换 Harness 时没收到结果/);
  queue.follow('b', 'c');
  assert.deepEqual(facts(queue, 'c')[0], ['r-1', undefined, undefined, undefined, 'unknown'], 'a plain handover starts another conversation');
});

test('messages the browser did not take are told of till a later save takes them, or they went', { timeout: 5_000 }, () => {
  const storage = memoryStorage(), { setItem } = storage;
  storage.setItem = (key, value) => {
    if (value.length > 1_000) throw new DOMException('full', 'QuotaExceededError');
    setItem(key, value);
  };
  const picture = (size: number) => ({ images: [{ type: 'image' as const, mimeType: 'image/png' as const, data: 'A'.repeat(size) }] });
  const queue = createSendQueue(storage, () => undefined);
  assert.equal(queue.unsaved(), false);
  queue.add(message('a', 'r-1', picture(500)));
  assert.equal(queue.unsaved(), false);
  queue.add(message('a', 'r-2', picture(500)));
  assert.equal(queue.unsaved(), true);
  queue.add(message('a', 'r-3'));
  assert.equal(queue.unsaved(), true, 'plain words after it are not saved either');
  queue.remove('a', 'r-1');
  assert.equal(queue.unsaved(), false, 'what still waits is saved');
  queue.add(message('a', 'r-4', picture(500)));
  assert.equal(queue.unsaved(), true);
  for (const { requestId } of queue.list('a')) queue.update('a', requestId, { state: 'delivered' });
  assert.equal(queue.unsaved(), false);

  const images = ['r-5', 'r-6'];
  for (const { requestId } of queue.list('a')) queue.remove('a', requestId);
  queue.add(message('a', 'r-7'));
  for (const id of images) queue.add(message('b', id, { ...picture(500), kind: 'steer', state: 'delivered' }));
  assert.equal(queue.unsaved(), false, 'what went gives its place to what waits');
  const reloaded = () => createSendQueue(storage, () => undefined).all().map(item => item.requestId);
  assert.deepEqual(reloaded(), ['r-7']);
  queue.remove('a', 'r-7');
  assert.deepEqual(reloaded(), [], 'words taken back do not come back');
  queue.add(message('a', 'r-8'));
  for (const id of ['r-9', 'r-10']) queue.add(message('b', id, picture(500)));
  assert.equal(queue.unsaved(), true);
  queue.remove('a', 'r-8');
  assert.equal(reloaded().includes('r-8'), false, 'also while pictures that wait do not fit');

  const nowhere = createSendQueue(undefined, () => undefined);
  assert.equal(nowhere.unsaved(), false);
  nowhere.add(message('a', 'r-1'));
  assert.equal(nowhere.unsaved(), true);
});
