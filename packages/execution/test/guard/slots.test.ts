import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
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
  assert.deepEqual([slots.pause(), slots.snapshot().job], [{ running: 0 }, 2]);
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

function gateWorld() {
  const slots = new Slots({ job: 1, task: 1, heavy: 1 });
  const granted: string[] = [];
  const take = (key: string, exclusive = false, signal?: AbortSignal) =>
    slots.gate.acquire(key, { who: key, command: key, exclusive }, signal).then(() => { granted.push(key); });
  const names = (rows: { who: string }[]) => rows.map(row => row.who);
  const state = () => { const { held, waiting } = slots.gate.snapshot(); return { held: names(held), waiting: names(waiting) }; };
  return { slots, gate: slots.gate, granted, take, state };
}

test('an exclusive command waits for the shared ones, later shared ones queue behind it and start together after it', async () => {
  const { gate, granted, take, state } = gateWorld();
  await Promise.all([take('s1'), take('s2')]);
  const all = [take('gate', true), take('s3'), take('s4'), take('s5')];
  assert.deepEqual(state(), { held: ['s1', 's2'], waiting: ['gate', 's3', 's4', 's5'] });
  gate.release('s1');
  assert.deepEqual(state().held, ['s2']);
  gate.release('s2');
  assert.deepEqual(state(), { held: ['gate'], waiting: ['s3', 's4', 's5'] });
  gate.release('gate');
  await Promise.all(all);
  assert.deepEqual(granted, ['s1', 's2', 'gate', 's3', 's4', 's5']);
  assert.deepEqual(state(), { held: ['s3', 's4', 's5'], waiting: [] });
});

test('exclusive commands run one at a time in arrival order, with what came between them between them', async () => {
  const { gate, take, state } = gateWorld();
  await take('a', true);
  const rest = [take('b', true), take('s1'), take('s2'), take('c', true)];
  assert.deepEqual(state().held, ['a']);
  gate.release('a');
  assert.deepEqual(state().held, ['b']);
  gate.release('b');
  assert.deepEqual(state(), { held: ['s1', 's2'], waiting: ['c'] });
  gate.release('s1');
  gate.release('s2');
  await Promise.all(rest);
  assert.deepEqual(state(), { held: ['c'], waiting: [] });
});

test('an exclusive command that leaves the queue frees the ones behind it, aborted or released', async () => {
  for (const leave of ['abort', 'release'] as const) {
    const { gate, take, state } = gateWorld();
    await take('s1');
    const stop = new AbortController();
    const gone = take('gate', true, stop.signal), behind = take('s2');
    if (leave === 'abort') stop.abort(); else gate.release('gate');
    await assert.rejects(gone);
    await behind;
    assert.deepEqual(state(), { held: ['s1', 's2'], waiting: [] }, leave);
    stop.abort();
    gate.release('s1');
    gate.release('s2');
    await take('next', true);
    assert.deepEqual(state(), { held: ['next'], waiting: [] }, leave);
  }
});

test('a paused host still lets the commands of its running steps through the gate', async () => {
  const { slots, take, state } = gateWorld();
  assert.deepEqual(slots.pause(), { running: 0 });
  await take('s1');
  assert.deepEqual(state().held, ['s1']);
  assert.deepEqual(slots.pause(), { running: 0 });
});

test('asking a paused host again tells the open pages nothing new', () => {
  const told: unknown[] = [];
  const slots = new Slots({ job: 1, task: 1, heavy: 1 }, { publish: (_topic, _kind, data) => { told.push(data); } });
  for (let i = 0; i < 3; i++) assert.deepEqual(slots.pause(), { running: 0 });
  assert.deepEqual(told, [{ paused: true, running: 0 }]);
  slots.resume();
  told.length = 0;
  slots.pause();
  assert.equal(told.length, 1);
});

test('pause queues work, abort removes waiters and resume drains in order', async () => {
  const slots = new Slots({ job: 1, task: 1, heavy: 1 });
  await slots.acquire('job', 'a');
  assert.deepEqual([slots.pause(), slots.snapshot().job], [{ running: 0 }, 1]);
  const abort = new AbortController();
  const b = slots.acquire('job', 'b', abort.signal);
  const c = slots.acquire('job', 'c');
  slots.release('job', 'a');
  abort.abort();
  await assert.rejects(b);
  assert.equal(slots.snapshot().job, 0);
  slots.resume();
  await c;
  assert.equal(slots.snapshot().job, 1);
});

test('a paused host gives its running steps heavy slots at once; tickets and tasks wait for the resume', async () => {
  const slots = new Slots({ job: 2, task: 1, heavy: 1 });
  await slots.acquire('job', 'a/1');
  slots.pause();
  const granted: string[] = [];
  const take = (kind: 'job' | 'task' | 'heavy', key: string) => slots.acquire(kind, key).then(() => { granted.push(`${kind} ${key}`); });
  const all = [take('job', 'a/2'), take('task', 'a/t'), take('heavy', 'a/1/1'), take('heavy', 'a/1/2')];
  await tick();
  assert.deepEqual(granted, ['heavy a/1/1']);
  assert.deepEqual(slots.pause(), { running: 1 });
  slots.release('heavy', 'a/1/1');
  await tick();
  assert.deepEqual(granted, ['heavy a/1/1', 'heavy a/1/2']);
  assert.ok(!slots.tryAcquire('job', 'a/3'));
  slots.resume();
  await Promise.all(all);
  assert.deepEqual(granted.slice(2).sort(), ['job a/2', 'task a/t']);
});

test('three independent queues enforce host-wide ceilings and FIFO across hubs', async () => {
  const limits = { job: 2, task: 3, heavy: 1 };
  const slots = new Slots(limits);
  await Promise.all((['job', 'task', 'heavy'] as const).map(async kind => {
    const order: number[] = [];
    let count = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 12 }, async (_, i) => {
      const key = `${i % 2 ? 'hub1' : 'hub2'}/${i}`;
      await slots.acquire(kind, key);
      order.push(i);
      peak = Math.max(peak, ++count);
      await tick();
      count--;
      slots.release(kind, key);
    }));
    assert.deepEqual(order, Array.from({ length: 12 }, (_, i) => i));
    assert.equal(peak, limits[kind]);
  }));
  assert.equal(slots.pause().running, 0);
});
