import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Slots } from '../../src/index.ts';

test('jobs rotate by runnable hub after the last grant, FIFO within each hub', async () => {
  const slots = new Slots({ job: 1, task: 1, heavy: 1 });
  assert.ok(slots.tryAcquire('job', 'b/1'));
  const order: string[] = [];
  const jobs = ['b/2', 'a/1', 'c/1', 'c/2', 'a/2'].map(key =>
    slots.acquire('job', key).then(() => {
      order.push(key);
      slots.release('job', key);
    }));
  slots.release('job', 'b/1');
  await Promise.all(jobs);
  assert.deepEqual(order, ['c/1', 'a/1', 'b/2', 'c/2', 'a/2']);
});

test('lowering a hub cap preserves jobs and skips a full hub even with queued claims', async () => {
  const slots = new Slots({ job: 3, task: 1, heavy: 1 });
  slots.setHubMax('a', 2);
  await slots.acquire('job', 'a/1');
  await slots.acquire('job', 'a/2');
  slots.setHubMax('a', 1);
  assert.ok(!slots.tryAcquire('job', 'a/3'));
  const third = slots.acquire('job', 'a/3');
  assert.ok(slots.tryAcquire('job', 'b/1'));
  assert.equal(slots.snapshot().job, 3);
  slots.release('job', 'a/1');
  assert.deepEqual(slots.waitingJobs('a'), ['3']);
  assert.deepEqual(slots.waitingJobs('b'), []);
  await slots.acquire('job', 'b/2');
  slots.setHubMax('a', 4);
  assert.equal(slots.hubMax('a'), 3);
  assert.deepEqual(slots.waitingJobs('a'), ['3']);
  slots.setMax('job', 4);
  await third;
  assert.equal(slots.snapshot().job, 4);
  assert.deepEqual(slots.waitingJobs('a'), []);
});

test('raising a hub cap drains immediately except while paused; cancelled waits disappear', async () => {
  const slots = new Slots({ job: 5, task: 2, heavy: 2 });
  slots.setHubMax('a', 1);
  await slots.acquire('job', 'a/1');
  const stop = new AbortController();
  const cancelled = slots.acquire('job', 'a/2', stop.signal);
  const third = slots.acquire('job', 'a/3');
  const fourth = slots.acquire('job', 'a/4');
  stop.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.deepEqual(slots.waitingJobs('a'), ['3', '4']);
  slots.setHubMax('a', 2);
  await third;
  assert.deepEqual(slots.pause(), { running: 2 });
  slots.setHubMax('a', 3);
  assert.deepEqual(slots.waitingJobs('a'), ['4']);
  slots.resume();
  await fourth;
  assert.equal(slots.snapshot().job, 3);
  const fifth = slots.acquire('job', 'a/5');
  slots.setHubMax('a', 0);
  await fifth;
  assert.equal(slots.hubMax('a'), 5);
});

for (const kind of ['task', 'heavy'] as const) {
  test(`${kind} retains global FIFO independent of job limits`, async () => {
    const slots = new Slots({ job: 1, task: 1, heavy: 1 });
    slots.setHubMax('a', 1);
    await slots.acquire('job', 'a/1');
    const order: string[] = [];
    await Promise.all(['a/1', 'a/2', 'b/1'].map(async key => {
      await slots.acquire(kind, key);
      order.push(key);
      slots.release(kind, key);
    }));
    assert.deepEqual(order, ['a/1', 'a/2', 'b/1']);
  });
}
