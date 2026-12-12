import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createBus, topics, type Message } from '@polyforge/events';

const run = 'run/demo/lib#7';

test('a snapshot precedes changes arriving while its source is reading', async () => {
  const bus = createBus();
  const source = Promise.withResolvers<number>();
  bus.snapshotOf('run', async topic => { assert.equal(topic, run); return source.promise; });
  bus.snapshotOf('host', async () => 'ok');
  const first = bus.publish(run, 'step.progress', 1);
  const messages: Message[] = [];
  const stop = bus.subscribe([run, 'host'], null, message => messages.push(message));
  const next = bus.publish(run, 'step.handed_off', 2);
  assert.deepEqual(messages, []);
  source.resolve(1);
  await setImmediate();
  stop();
  bus.publish(run, 'step.ended', 3);
  assert.deepEqual(messages, [{ reset: true, epoch: first.epoch, seq: 1, snapshot: { [run]: 1, host: 'ok' } }, next]);
});

test('resume keeps the exact ring boundary, filters by hub and hands over to live delivery', async () => {
  const bus = createBus();
  const first = bus.publish(run, 'run.opened', null);
  const missed = bus.publish(run, 'step.progress', 2);
  for (let i = 0; i < 9999; i++) bus.publish(topics.run('other', 'lib#7'), 'step.progress', i);
  const messages: Message[] = [];
  const stop = bus.subscribe([run], first, message => messages.push(message));
  const live = bus.publish(run, 'run.recovered', {});
  stop();
  assert.deepEqual(messages, [missed, live]);
  for (const current of [bus, createBus()]) {
    current.snapshotOf('run/', async () => 'fresh');
    const snapshots: Message[] = [];
    current.subscribe([run], first, value => snapshots.push(value));
    await setImmediate();
    assert.deepEqual(snapshots, [{ epoch: current.epoch, seq: current === bus ? 10002 : 0, reset: true, snapshot: { [run]: 'fresh' } }]);
  }
});

test('unsubscribe cancels a pending reset and all queued changes', async () => {
  const bus = createBus();
  const messages: Message[] = [];
  bus.subscribe([run], null, message => messages.push(message))();
  bus.publish(run, 'step.progress', null);
  await setImmediate();
  assert.deepEqual(messages, []);
});
