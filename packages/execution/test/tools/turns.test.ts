// Whose turn it is: every `pf step run` command passes the host's gate, a heavy one takes its slot after it, and
// each way a command can end or be given up leaves nothing held.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { world } from './world.ts';

type Lease = { id: string; path?: string; waiting?: string };
const header: import('@polyforge/contract').LaneHeader = { format: 1, summary: 'Turns', lane: 'custom', steps: [{ id: 'work', run: 'session', brief: 'step.md' }] };

async function turns(t: Parameters<typeof world>[0]) {
  const w = world(t, header);
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  const { gate } = w.guard.slots;
  const begin = async (more: { heavy?: boolean; exclusive?: boolean; wait?: number } = {}, signal?: AbortSignal): Promise<Lease> =>
    await w.tools.call(w.worker, '/step/run', { phase: 'begin', argv: ['npm', 'test'], ...more }, signal);
  const end = (lease: Lease) => w.tools.call(w.worker, '/step/run', { phase: 'end', id: lease.id, exit: 0 });
  const outside = { who: 'pf ops exclusive', command: 'gate', exclusive: true };
  const counts = () => { const { held, waiting } = gate.snapshot(); return [held.length, waiting.length, w.guard.slots.snapshot().heavy]; };
  const until = async (want: number[]) => {
    for (const stop = Date.now() + 20_000; Date.now() < stop && String(counts()) !== String(want);) await new Promise(r => setTimeout(r, 5));
    assert.deepEqual(counts(), want, 'held, waiting, heavy');
  };
  return { ...w, gate, begin, end, outside, counts, until };
}

test('a command without options waits for an exclusive one and starts by itself after it', async t => {
  const { gate, begin, end, outside, until, wi } = await turns(t);
  await gate.acquire('session/1', outside);
  let started = false;
  const waiting = begin().then(lease => { started = true; return lease; });
  await until([1, 1, 0]);
  assert.equal(started, false);
  const [row] = gate.snapshot().waiting;
  assert.deepEqual({ ...row, since: '' }, { who: `${wi} work`, command: 'npm test', exclusive: false, wi, since: '' });
  gate.release('session/1');
  const lease = await waiting;
  assert.deepEqual([lease.id, typeof lease.path], ['1', 'string']);
  await end(lease);
  await until([0, 0, 0]);
});

test('a heavy exclusive command and a heavy shared one arriving together both finish, whichever is first', async t => {
  const { begin, end, until } = await turns(t);
  for (const first of [true, false]) {
    await Promise.all([begin({ heavy: true, exclusive: first }).then(end), begin({ heavy: true, exclusive: !first }).then(end),
      begin({ heavy: true }).then(end)]);
    await until([0, 0, 0]);
  }
});

test('stopping the step frees what its commands hold and what they wait for', async t => {
  const { begin, gate, outside, until, tools, owner, wi } = await turns(t);
  await begin({ heavy: true });
  await begin();
  const refused = [begin({ exclusive: true }), begin()].map(waiting => assert.rejects(waiting));
  await until([2, 2, 1]);
  await tools.call(owner, '/run/stop', { wi });
  await Promise.all(refused);
  await until([0, 0, 0]);
  await gate.acquire('session/1', outside);
});

test('a stopped step keeps its turn until its processes have ended, and gives it back when stopping them fails', async t => {
  for (const fails of [false, true]) {
    const { begin, until, tools, owner, wi, options } = await turns(t);
    const ended = Promise.withResolvers<void>();
    const stopping = Promise.withResolvers<void>();
    options.sessions!.stop = () => { stopping.resolve(); return ended.promise; };
    await begin({ heavy: true, exclusive: true });
    const stopped = tools.call(owner, '/run/stop', { wi });
    await stopping.promise;
    await until([1, 0, 1]);
    if (fails) ended.reject(new Error('did not stop')); else ended.resolve();
    if (fails) await assert.rejects(stopped, /did not stop/); else await stopped;
    await until([0, 0, 0]);
  }
});

test('stopping the step while a command waits for its heavy slot gives the gate back', async t => {
  const { begin, guard, until, tools, owner, wi } = await turns(t);
  await guard.slots.acquire('heavy', 'other');
  const refused = assert.rejects(begin({ heavy: true }));
  await until([1, 0, 1]);
  await tools.call(owner, '/run/stop', { wi });
  await refused;
  await until([0, 0, 1]);
});

test('a caller that hangs up while it waits leaves neither queue occupied', async t => {
  const { begin, gate, guard, outside, until } = await turns(t);
  await gate.acquire('session/1', outside);
  const first = new AbortController();
  const queued = assert.rejects(begin({}, first.signal), { name: 'AbortError' });
  await until([1, 1, 0]);
  first.abort();
  await queued;
  await until([1, 0, 0]);
  gate.release('session/1');
  await guard.slots.acquire('heavy', 'other');
  const second = new AbortController();
  const heavy = assert.rejects(begin({ heavy: true }, second.signal), { name: 'AbortError' });
  await until([1, 0, 1]);
  second.abort();
  await heavy;
  await until([0, 0, 1]);
});

test('a caller that hangs up as its turn comes holds nothing', async t => {
  const { begin, gate, outside, until } = await turns(t);
  await gate.acquire('session/1', outside);
  const caller = new AbortController();
  const refused = assert.rejects(begin({}, caller.signal), { name: 'AbortError' });
  await until([1, 1, 0]);
  gate.release('session/1');
  caller.abort();
  await refused;
  await until([0, 0, 0]);
});

test('a wait past its limit answers what it waits for, holds nothing and leaves no evidence', async t => {
  const { begin, end, gate, guard, outside, until, dir } = await turns(t);
  await gate.acquire('session/1', outside);
  assert.deepEqual(await begin({ wait: 50 }), { id: '1', waiting: '还在等全套门禁' });
  await until([1, 0, 0]);
  gate.release('session/1');
  const running = await begin({ wait: 50 });
  assert.equal(running.waiting, undefined);
  assert.equal((await begin({ exclusive: true, wait: 50 })).waiting, '还在等正在跑的测试收尾');
  await until([1, 0, 0]);
  await guard.slots.acquire('heavy', 'other');
  assert.equal((await begin({ heavy: true, wait: 50 })).waiting, '还在等重任务名额');
  await until([1, 0, 1]);
  await new Promise(resolve => setTimeout(resolve, 80));
  await end(running);
  await until([0, 0, 1]);
  assert.equal(readFileSync(`${dir}/evidence.jsonl`, 'utf8').trim().split('\n').length, 1);
});

test('closing the connection, as a host restart does, frees what its steps held and waited for', async t => {
  const { begin, guard, until, counts } = await turns(t);
  await begin({ heavy: true });
  const refused = assert.rejects(begin({ exclusive: true }));
  await until([1, 1, 1]);
  await guard.close();
  await refused;
  assert.deepEqual(counts(), [0, 0, 0]);
});
