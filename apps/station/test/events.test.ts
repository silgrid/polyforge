import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBus } from '@polyforge/events';
import { pollEvents } from '../src/events.ts';

test('long poll returns a snapshot then all missed changes, and waits only for selected topics', async () => {
  const bus = createBus();
  bus.snapshotOf('host', async () => 'idle');
  const query = new URLSearchParams({ topics: 'host,run/local/a', wait: '25s' });
  assert.deepEqual(await pollEvents(bus, query), [{ reset: true, epoch: bus.epoch, seq: 0,
    snapshot: { host: 'idle', 'run/local/a': null } }]);
  query.set('since', `${bus.epoch}:0`);
  const one = bus.publish('host', 'slots.changed', {});
  bus.publish('run/other/a', 'run.opened', {});
  const two = bus.publish('run/local/a', 'run.opened', {});
  assert.deepEqual(await pollEvents(bus, query), [one, two]);
  query.set('since', `${bus.epoch}:${two.seq}`);
  const pending = pollEvents(bus, query);
  bus.publish('hub/local', 'hub.heartbeat', {});
  const three = bus.publish('host', 'slots.changed', {});
  assert.deepEqual(await pending, [three]);
});

test('a closed request releases its subscription, timeout is empty, invalid input is refused', async () => {
  const bus = createBus();
  const query = new URLSearchParams({ topics: 'host', since: `${bus.epoch}:0` });
  const abort = new AbortController();
  const result = pollEvents(bus, query, abort.signal);
  abort.abort();
  assert.deepEqual(await result, []);
  query.set('wait', '0s');
  assert.deepEqual(await pollEvents(bus, query), []);
  for (const invalid of ['', 'topics=host&since=123', 'topics=host&wait=forever', 'topics=host,']) {
    await assert.rejects(pollEvents(bus, new URLSearchParams(invalid)), { status: 400 });
  }
});
