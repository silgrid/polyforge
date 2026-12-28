import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { LANE_FORMAT, type LaneHeader } from '@polyforge/contract';
import { ticketAddressBook } from '../../src/addressbook.ts';
import { save, world } from './world.ts';

const header: LaneHeader = { format: LANE_FORMAT, summary: 'Wake', lane: 'wake', steps: [
  { id: 'alpha', run: 'session', brief: 'alpha.md' },
  { id: 'beta', run: 'session', brief: 'beta.md' },
  { id: 'gamma', run: 'session', brief: 'gamma.md', access: { network: 'open' } },
  { id: 'sync', run: 'tool:sync' },
] };
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (f: () => boolean) => { for (const end = Date.now() + 20_000; !f() && Date.now() < end;) await tick(1); return f(); };

function wakeWorld(t: Parameters<typeof world>[0], more: Parameters<typeof world>[2] = {}) {
  const w = world(t, header, more);
  (w.settings as { step: Record<string, unknown> }).step = {
    alpha: { models: ['pi:vendor-alpha/model-a'] },
    beta: { models: ['claude:model-b'] },
    gamma: { models: ['antigravity:gemini-4-neon-low'] },
  };
  return w;
}

function recorder(w: ReturnType<typeof world>) {
  const rec = {
    starts: [] as { id: string; harness: string; requested?: { model?: { id?: string; provider?: string }; effort?: string }; env?: Readonly<Record<string, string>> }[],
    resumes: [] as { id: string; env?: Readonly<Record<string, string>> }[],
    delivers: [] as { id: string; text: string; dispatch?: string }[],
    holds: [] as string[],
    mailResumes: [] as { id: string; kind?: string }[],
    stops: [] as string[],
    promotes: [] as string[],
    expired: [] as string[],
    failed: [] as Record<string, unknown>[],
  };
  let n = 0;
  const sessions = w.options.sessions!;
  sessions.start = async (_, input) => {
    const id = `w${++n}`;
    rec.starts.push({ id, harness: input.harness, requested: input.requested, env: input.profile?.env });
    return { id };
  };
  sessions.resume = async (_, input) => {
    rec.resumes.push({ id: input.id, env: input.profile?.env });
    return { id: input.id };
  };
  sessions.deliver = async (_, input) => { rec.delivers.push(structuredClone(input)); return { accepted: true }; };
  sessions.stop = (_, input) => { rec.stops.push(input.id); };
  sessions.promote = id => { rec.promotes.push(id); };
  const mailbox = w.options.mailbox!;
  mailbox.hold = async id => { rec.holds.push(id); };
  mailbox.resume = async (id, kind) => { rec.mailResumes.push({ id, kind }); };
  mailbox.expireDispatch = async (id, reason) => { rec.expired.push(`${id}:${reason}`); };
  w.options.memberFailed = failure => { rec.failed.push(failure); };
  return rec;
}

test('waking a sleeping member starts one woken session with the wake brief, address book and held mail', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  save(w.dir, 'lane/alpha.md', '# Alpha：写实现\n\nwork');
  save(w.dir, 'lane/beta.md', '# Beta：独立检查\n\ncheck');
  const result = await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  assert.equal(result.state, 'started');
  assert.equal(result.session, 'w1');
  assert.equal(rec.starts.length, 1);
  assert.equal(rec.starts[0]!.harness, 'claude');
  assert.deepEqual(rec.starts[0]!.requested?.model, { id: 'model-b' });
  assert.equal(rec.starts[0]!.env?.PF_ROUND, '0');
  assert.equal(rec.starts[0]!.env?.PF_STEP, 'beta');
  const members = w.guard.members(w.wi);
  assert.ok(members.agents.alpha && members.agents.beta && members.agents.gamma && members.butler);
  assert.deepEqual(w.guard.view('w1'), { wi: w.wi, step: 'beta', round: 0, session: 'w1' });
  assert.deepEqual(w.guard.members(w.wi).woken.beta, {
    session: 'w1', seq: 1, at: w.guard.members(w.wi).woken.beta!.at, model: 'claude:model-b', live: true,
  });
  assert.equal(rec.delivers.length, 1);
  assert.equal('dispatch' in rec.delivers[0]!, false);
  const text = rec.delivers[0]!.text;
  assert.ok(text.startsWith('还没正式轮到你，是 alpha 的消息叫醒了你。'));
  assert.ok(text.includes('## 地址簿'));
  assert.ok(text.includes(`| alpha | agent:${members.agents.alpha}@localhost | Alpha：写实现 |`));
  assert.ok(text.includes(`| beta | agent:${members.agents.beta}@localhost | Beta：独立检查 |`));
  assert.ok(text.includes(`| gamma | agent:${members.agents.gamma}@localhost | gamma |`));
  assert.ok(text.includes(`| butler | agent:${members.butler}@localhost | 票管家 |`));
  assert.deepEqual(rec.holds, ['w1']);
  assert.deepEqual(rec.mailResumes, [{ id: 'w1', kind: 'ordinary' }]);
  const book = ticketAddressBook(w.guard, w.options.root, w.wi);
  assert.ok(book.includes(`| beta | agent:${members.agents.beta}@localhost | Beta：独立检查 |`));
});

for (const pick of [
  { step: 'alpha', harness: 'pi', model: 'vendor-alpha/model-a' },
  { step: 'beta', harness: 'claude', model: 'model-b' },
  { step: 'gamma', harness: 'antigravity', model: 'gemini-4-neon-low' },
]) {
  test(`${pick.harness} ordinary wake starts without a dispatch stamp and round is zero`, async t => {
    const w = wakeWorld(t);
    const rec = recorder(w);
    await w.start();
    const result = await w.tools.wake({ wi: w.wi, step: pick.step, from: 'butler' });
    assert.equal(result.state, 'started');
    assert.equal(rec.starts.length, 1);
    assert.equal(rec.starts[0]!.harness, pick.harness);
    assert.equal(rec.starts[0]!.env?.PF_ROUND, '0');
    assert.equal(rec.starts[0]!.env?.PF_STEP, pick.step);
    assert.equal(rec.delivers.length, 1);
    assert.equal('dispatch' in rec.delivers[0]!, false);
    assert.ok(rec.delivers[0]!.text.startsWith('还没正式轮到你，是 butler 的消息叫醒了你。'));
    assert.equal(w.guard.get(w.wi).round, 0);
  });
}

test('a step session that is still starting counts as work', async t => {
  const w = wakeWorld(t);
  recorder(w);
  await w.start();
  assert.equal(w.tools.working(), false);
  const { promise, resolve } = Promise.withResolvers<{ id: string }>();
  let starting = false;
  w.options.sessions!.start = () => { starting = true; return promise; };
  const woken = w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  assert.ok(await until(() => starting));
  assert.deepEqual([w.tools.working(), w.guard.members(w.wi).woken.beta?.live], [true, undefined]);
  resolve({ id: 'w1' });
  await woken;
  assert.equal(w.tools.working(), false);
});

test('two letters arriving together start one session; the second flushes mail with the not-yet-turn line', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  const [first, second] = await Promise.all([
    w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' }),
    w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' }),
  ]);
  assert.deepEqual([first.state, second.state], ['started', 'awake']);
  assert.equal(rec.starts.length, 1);
  assert.equal(rec.delivers.length, 1);
  assert.deepEqual(rec.mailResumes, [
    { id: 'w1', kind: 'ordinary' },
    { id: 'w1', kind: 'ordinary' },
  ]);
});

test('dispatching an awake member promotes its session and waits for an opening to notify', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  rec.delivers.length = 0;
  let wake: (() => void) | undefined;
  w.options.sessions!.onAvailable = (_id, _source, listener) => { wake = listener; return () => { wake = undefined; }; };
  const deliver = w.options.sessions!.deliver;
  let attempts = 0;
  w.options.sessions!.deliver = async (p, input, signal) => {
    if (input.text.includes('正式轮次')) {
      attempts++;
      if (attempts === 1) return { accepted: false, deferred: true, reason: 'turn-busy' };
    }
    return deliver(p, input, signal);
  };
  const promoted = await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'beta', context: '核对 F1' });
  assert.deepEqual(promoted, { session: 'w1', step: 'beta', round: 1 });
  assert.equal(rec.starts.length, 1);
  assert.deepEqual(rec.promotes, ['w1']);
  assert.equal(w.guard.members(w.wi).woken.beta, undefined);
  assert.equal(w.guard.get(w.wi).session, 'w1');
  assert.deepEqual(w.guard.view('w1'), { wi: w.wi, step: 'beta', round: 1, session: 'w1' });
  assert.deepEqual(w.guard.ledger(w.wi).at(-1)?.change, { kind: 'step.started', step: 'beta', session: 'w1', model: 'claude:model-b' });
  assert.equal(attempts, 1);
  assert.equal(rec.delivers.length, 0);
  wake?.();
  for (let i = 0; i < 20 && rec.delivers.length === 0; i++) await tick();
  assert.equal(attempts, 2);
  assert.match(rec.delivers.at(-1)!.text, /正式轮次 1/);
  assert.match(rec.delivers.at(-1)!.text, /当前步骤 beta/);
  assert.match(rec.delivers.at(-1)!.text, /核对 F1/);
});

test('wake resumes the previous session with the held mail, and falls back to a new conversation when resume fails', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  await w.tools.ended('w1', 'ended_without_result');
  assert.equal(w.guard.members(w.wi).woken.beta?.live, false);
  rec.mailResumes.length = 0;
  rec.delivers.length = 0;
  const resumed = await w.tools.wake({ wi: w.wi, step: 'beta', from: 'gamma' });
  assert.deepEqual(resumed, { state: 'started', session: 'w1', step: 'beta' });
  assert.equal(rec.resumes.length, 1);
  assert.equal(rec.resumes[0]!.env?.PF_ROUND, '0');
  assert.equal(rec.starts.length, 1);
  assert.equal(rec.delivers.length, 0);
  assert.deepEqual(rec.mailResumes, [{ id: 'w1', kind: 'ordinary' }]);
  await w.tools.ended('w1', 'ended_without_result');
  w.options.sessions!.resume = async () => { throw new Error('session gone'); };
  const opened = await w.tools.wake({ wi: w.wi, step: 'beta', from: 'gamma' });
  assert.equal(opened.state, 'started');
  assert.equal(opened.session, 'w2');
  assert.equal(rec.starts.length, 2);
  assert.equal(rec.delivers.length, 1);
  assert.ok(rec.delivers[0]!.text.startsWith('还没正式轮到你，是 gamma 的消息叫醒了你。'));
  assert.equal(w.guard.members(w.wi).woken.beta?.session, 'w2');
});

test('a start failure reports member failed; a delivery failure closes the session and skips mail expiry', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  w.options.sessions!.start = async () => { throw new Error('没有可用模型'); };
  await assert.rejects(w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' }), /没有可用模型/);
  assert.equal(rec.failed.length, 1);
  assert.equal(rec.failed[0]!.step, 'beta');
  assert.match(String(rec.failed[0]!.reason), /没有可用模型/);
  assert.equal(w.guard.members(w.wi).woken.beta, undefined);
  assert.ok(w.calls.includes('revoke'));
  rec.failed.length = 0;
  w.options.sessions!.start = async () => ({ id: 'w-bad' });
  w.options.sessions!.deliver = async () => { throw new Error('502 bad gateway'); };
  await assert.rejects(w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' }), /502 bad gateway/);
  assert.equal(rec.failed.length, 1);
  assert.equal(w.guard.members(w.wi).woken.beta?.live, false);
  assert.deepEqual(rec.stops, ['w-bad']);
  assert.equal(rec.mailResumes.length, 0);
});

test('wake waits for a job slot and starts once one is available', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  const slots = w.guard.slots;
  slots.setMax('job', 1);
  slots.release('job', `test/${w.wi}`);
  await slots.acquire('job', 'test/other');
  const pending = w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  await tick(10);
  assert.equal(rec.starts.length, 0);
  slots.release('job', 'test/other');
  const result = await pending;
  assert.equal(result.state, 'started');
  assert.equal(rec.starts.length, 1);
});

test('parking while a wake is starting closes the new session and leaves the mail untouched', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  w.options.sessions!.start = async () => { entered = true; await gate; return { id: 'w-park' }; };
  const pending = w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  for (let i = 0; i < 50 && !entered; i++) await tick();
  assert.equal(entered, true);
  assert.equal((await w.tools.pause(w.wi)).status, 'needs_owner');
  release();
  const result = await pending;
  assert.deepEqual(result, { state: 'queued', step: 'beta' });
  assert.deepEqual(rec.stops, ['w-park']);
  assert.equal(w.guard.members(w.wi).woken.beta?.live ?? false, false);
  assert.equal(rec.mailResumes.length, 0);
});

test('waking while a ticket is parked only queues', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.pause(w.wi);
  const result = await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  assert.deepEqual(result, { state: 'queued', step: 'beta' });
  assert.equal(rec.starts.length, 0);
  assert.equal(rec.delivers.length, 0);
});

test('a tool start stops every awake member and lists them', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.wake({ wi: w.wi, step: 'alpha', from: 'butler' });
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'butler' });
  const result = await w.tools.call(w.owner, '/run/sync', { wi: w.wi });
  assert.equal(result.status, 'ff');
  assert.deepEqual([...(result.stopped ?? [])].sort(), ['alpha', 'beta']);
  assert.deepEqual(rec.stops.sort(), ['w1', 'w2']);
  const members = w.guard.members(w.wi);
  assert.equal(members.woken.alpha?.live, false);
  assert.equal(members.woken.beta?.live, false);
  await w.guard.apply(w.wi, { kind: 'tool.started', tool: 'sync', step: 'sync' }, w.guard.get(w.wi));
  const queued = await w.tools.wake({ wi: w.wi, step: 'gamma', from: 'butler' });
  assert.deepEqual(queued, { state: 'queued', step: 'gamma' });
  const starts = rec.starts.length;
  assert.equal(starts, 2);
  await w.guard.apply(w.wi, { kind: 'tool.done', tool: 'sync' });
  const started = await w.tools.wake({ wi: w.wi, step: 'gamma', from: 'butler' });
  assert.equal(started.state, 'started');
  assert.equal(rec.starts.length, starts + 1);
});

test('a member still waking when a tool starts is stopped and listed too', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  w.options.sessions!.start = async () => { entered = true; await gate; return { id: 'w-late' }; };
  const waking = w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  for (let i = 0; i < 50 && !entered; i++) await tick();
  const tool = w.tools.call(w.owner, '/run/sync', { wi: w.wi });
  await tick(10);
  release();
  await waking;
  const result = await tool;
  assert.deepEqual(result.stopped, ['beta']);
  assert.equal(w.guard.members(w.wi).woken.beta?.live, false);
  assert.ok(rec.stops.includes('w-late'));
});

test('dispatching an awake member with a model closes the old session and opens the new model', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  const dispatched = await w.tools.call(w.owner, '/agent/start', {
    role: 'step', wi: w.wi, step: 'beta', harness: 'claude', model: 'explicit-model', effort: 'high',
  });
  assert.deepEqual(dispatched, { session: 'w2', step: 'beta', round: 1 });
  assert.deepEqual(rec.stops, ['w1']);
  assert.equal(rec.starts.length, 2);
  assert.equal(rec.starts[1]!.harness, 'claude');
  assert.deepEqual(rec.starts[1]!.requested, { model: { id: 'explicit-model' }, effort: 'high' });
  assert.equal(w.guard.members(w.wi).woken.beta, undefined);
  assert.deepEqual(w.guard.ledger(w.wi).at(-1)?.change, {
    kind: 'step.started', step: 'beta', session: 'w2', model: 'claude:explicit-model:high',
  });
});

test('promotion queued behind a stop rejects and leaves the ticket awaiting the butler', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  let open!: () => void;
  const hold = w.guard.withStep(w.wi, 'w1', () => new Promise<void>(resolve => { open = resolve; }));
  await tick();
  const stop = w.tools.call(w.owner, '/run/stop', { wi: w.wi });
  const start = w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'beta' });
  await tick(2);
  open();
  await hold;
  await stop;
  await assert.rejects(start, /Not the current session/);
  assert.equal(w.guard.get(w.wi).awaiting, 'butler');
  assert.equal(w.guard.get(w.wi).session, undefined);
  assert.equal(w.guard.ledger(w.wi).filter(e => e.change.kind === 'step.started').length, 0);
  assert.ok(rec.stops.includes('w1'));
});

test('pause racing a promotion stops the member, parks the ticket and rejects the promotion', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  let open!: () => void;
  const hold = w.guard.withStep(w.wi, 'w1', () => new Promise<void>(resolve => { open = resolve; }));
  await tick();
  const pause = w.tools.pause(w.wi);
  const start = w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'beta' });
  await tick(2);
  open();
  await hold;
  assert.equal((await pause).status, 'needs_owner');
  await assert.rejects(start, /Not the current session/);
  assert.equal(w.guard.get(w.wi).status, 'needs_owner');
  assert.equal(w.guard.get(w.wi).session, undefined);
  assert.ok(rec.stops.includes('w1'));
});

test('promotion while a wake brief is pending sends one combined text and releases mail after it', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  const listeners = new Set<() => void>();
  let busy = true;
  w.options.sessions!.onAvailable = (_id, _source, listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  w.options.sessions!.deliver = async (_, input) => {
    if (busy) return { accepted: false, deferred: true };
    rec.delivers.push(structuredClone(input));
    return { accepted: true };
  };
  assert.equal((await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' })).state, 'started');
  assert.deepEqual(rec.mailResumes, []);
  assert.equal((await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' })).state, 'awake');
  assert.deepEqual(rec.mailResumes, [], 'a pending brief keeps mail held');
  assert.equal(rec.delivers.length, 0);
  const promoted = await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'beta', context: '检查 F2' });
  assert.deepEqual(promoted, { session: 'w1', step: 'beta', round: 1 });
  await tick(10);
  assert.equal(rec.delivers.length, 0);
  busy = false;
  for (const listener of [...listeners]) listener();
  await until(() => rec.delivers.length === 1 && rec.mailResumes.length === 1);
  assert.equal(rec.delivers.length, 1);
  const text = rec.delivers[0]!.text;
  assert.match(text, /正式轮次 1/);
  assert.match(text, /检查 F2/);
  assert.match(text, /还没轮到你时：可以读、跑检查、回信/);
  assert.match(text, /不改被审的代码，不提交/);
  assert.deepEqual(rec.mailResumes, [{ id: 'w1', kind: 'ordinary' }]);
  assert.deepEqual(rec.stops, []);
  assert.equal(w.guard.get(w.wi).session, 'w1');
  assert.equal(w.guard.get(w.wi).awaiting, 'session');
});

test('a failed promotion notice closes the session and records step.ended delivery failed', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  const deliver = w.options.sessions!.deliver;
  w.options.sessions!.deliver = async () => { throw new Error('502 bad gateway'); };
  await assert.rejects(w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'beta', context: 'ctx' }), /502 bad gateway/);
  assert.ok(rec.stops.includes('w1'));
  assert.deepEqual(w.guard.ledger(w.wi).at(-1)?.change, { kind: 'step.ended', session: 'w1', cause: 'delivery failed' });
  assert.equal(w.guard.get(w.wi).session, undefined);
  assert.equal(w.guard.get(w.wi).awaiting, 'butler');
  assert.equal(w.guard.members(w.wi).woken.beta, undefined);
  w.options.sessions!.deliver = deliver;
  rec.delivers.length = 0;
  const retry = await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'beta', context: 'again' });
  assert.equal((retry as { session: string }).session, 'w2');
  assert.equal(rec.starts.length, 2);
  assert.equal(rec.delivers.length, 1);
  assert.match(rec.delivers[0]!.text, /again/);
  assert.deepEqual(w.guard.ledger(w.wi).at(-1)?.change, { kind: 'step.started', step: 'beta', session: 'w2', model: 'claude:model-b' });
});

test('wakes and dispatch share one slot waiter, and tools do not wait for it', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  const slots = w.guard.slots;
  slots.setMax('job', 1);
  slots.release('job', `test/${w.wi}`);
  await slots.acquire('job', 'test/other');
  const alpha = w.tools.wake({ wi: w.wi, step: 'alpha', from: 'butler' });
  await tick(5);
  const beta = w.tools.wake({ wi: w.wi, step: 'beta', from: 'butler' });
  const gamma = w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'gamma' });
  const sync = await Promise.race([w.tools.call(w.owner, '/run/sync', { wi: w.wi }), tick(1000).then(() => 'HANG' as const)]);
  assert.equal((sync as { status?: string }).status, 'ff');
  assert.equal(rec.failed.length, 0);
  assert.deepEqual(rec.starts, []);
  slots.release('job', 'test/other');
  const [ra, rb, rc] = await Promise.all([alpha, beta, gamma]);
  assert.equal(ra.state, 'started');
  assert.equal(rb.state, 'started');
  assert.equal((rc as { session: string }).session.length > 0, true);
  assert.equal(rec.starts.length, 3);
  assert.equal(rec.failed.length, 0);
});

test('every step brief carries the not-yet-turn rule for formal dispatch and wake', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'alpha' });
  const formal = rec.delivers.at(-1)!.text;
  assert.match(formal, /还没轮到你时：可以读、跑检查、回信、建自己的检出目录、写自己的 `artifacts\/` 记录；不改被审的代码，不提交/);
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  const wakeBrief = rec.delivers.at(-1)!.text;
  assert.match(wakeBrief, /还没轮到你时：可以读、跑检查、回信/);
  assert.match(wakeBrief, /不改被审的代码，不提交/);
});

test('repeating a model dispatch for the running formal step returns the same session', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  const call = () => w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'beta', harness: 'claude', model: 'm9' });
  const [first, second] = await Promise.all([call(), call()]);
  assert.deepEqual(first, second);
  assert.equal(rec.starts.length, 1);
  assert.deepEqual(rec.stops, []);
  assert.equal(w.guard.ledger(w.wi).filter(e => e.change.kind === 'step.ended').length, 0);
  assert.equal(w.guard.get(w.wi).round, 1);
});

test('resumed wake records the previous dispatch model and a fallback new wake uses current settings', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'beta', harness: 'claude', model: 'explicit' });
  await w.tools.ended('w1', 'exit');
  const resumed = await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  assert.deepEqual(resumed, { state: 'started', session: 'w1', step: 'beta' });
  assert.equal(rec.resumes.length, 1);
  assert.equal(w.guard.members(w.wi).woken.beta?.model, 'claude:explicit');
  await w.tools.ended('w1', 'ended_without_result');
  await w.guard.settings(w.wi, run => ({ settings: { ...run.settings, step: { beta: { models: ['pi:vendor/new'] } } }, result: 0 }));
  w.options.sessions!.resume = async () => { throw new Error('gone'); };
  const opened = await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  assert.equal(opened.state, 'started');
  assert.equal(opened.session, 'w2');
  assert.equal(rec.starts.at(-1)!.harness, 'pi');
  assert.deepEqual(rec.starts.at(-1)!.requested?.model, { provider: 'vendor', id: 'new' });
  assert.equal(w.guard.members(w.wi).woken.beta?.model, 'pi:vendor/new');
});

test('a refused tool start leaves awake members untouched', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.wake({ wi: w.wi, step: 'alpha', from: 'butler' });
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  let entered = false;
  const start = w.options.sessions!.start;
  w.options.sessions!.start = async (...args) => { entered = true; await gate; return start(...args); };
  const dispatch = w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'beta' });
  assert.equal(await until(() => entered), true);
  const sync = w.tools.call(w.owner, '/run/sync', { wi: w.wi });
  await tick(5);
  open();
  await dispatch;
  await assert.rejects(sync, /Stale step@round/);
  assert.equal(w.guard.members(w.wi).woken.alpha?.live, true);
  assert.deepEqual(rec.stops, []);
});

test('wake requests queued before a stop do not start after it', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  const start = w.options.sessions!.start;
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  let entered = false;
  w.options.sessions!.start = async (...args) => { entered = true; await gate; return start(...args); };
  const first = w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  const second = w.tools.wake({ wi: w.wi, step: 'beta', from: 'gamma' });
  assert.equal(await until(() => entered), true);
  await w.tools.call(w.owner, '/run/stop', { wi: w.wi });
  open();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual([a.state, b.state], ['queued', 'queued']);
  assert.equal(rec.starts.length, 1);
  assert.ok(rec.stops.includes('w1'));
  assert.equal(w.guard.members(w.wi).woken.beta?.live ?? false, false);
});

test('pf run stop returns immediately while a brief is being submitted and later letters still wake', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  const deliver = w.options.sessions!.deliver;
  let entered = false;
  let fail!: (error: Error) => void;
  w.options.sessions!.deliver = () => { entered = true; return new Promise((_, reject) => { fail = reject; }); };
  const dispatch = w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'beta' });
  assert.equal(await until(() => entered), true);
  const stopped = await Promise.race([w.tools.call(w.owner, '/run/stop', { wi: w.wi }), tick(100).then(() => 'HANG' as const)]);
  assert.notEqual(stopped, 'HANG');
  assert.ok(rec.stops.includes('w1'));
  assert.equal(w.guard.get(w.wi).awaiting, 'butler');
  fail(new Error('aborted'));
  await assert.rejects(dispatch, /aborted/);
  w.options.sessions!.deliver = deliver;
  const woken = await w.tools.wake({ wi: w.wi, step: 'gamma', from: 'butler' });
  assert.equal(woken.state, 'started');
  assert.equal(w.guard.members(w.wi).woken.gamma?.live, true);
  await w.tools.call(w.owner, '/run/stop', { wi: w.wi });
  assert.equal(w.guard.members(w.wi).woken.gamma?.live, false);
  const again = await w.tools.wake({ wi: w.wi, step: 'beta', from: 'butler' });
  assert.equal(again.state, 'started');
  assert.equal(w.guard.members(w.wi).woken.beta?.live, true);
});

test('a session exit queued behind promotion records step.ended for the promoted session', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  let open!: () => void;
  const gate = new Promise<{ accepted: true }>(resolve => { open = () => resolve({ accepted: true }); });
  w.options.sessions!.deliver = () => gate;
  const promoted = w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'beta' });
  await tick(5);
  const end = w.tools.ended('w1', 'ended_without_result');
  open();
  await promoted;
  await end;
  const changes = w.guard.ledger(w.wi).map(e => e.change.kind);
  assert.deepEqual(changes.slice(-2), ['step.started', 'step.ended']);
  assert.deepEqual(w.guard.ledger(w.wi).at(-1)?.change, { kind: 'step.ended', session: 'w1', cause: 'ended_without_result' });
  assert.equal(w.guard.get(w.wi).session, undefined);
  assert.equal(w.guard.get(w.wi).awaiting, 'butler');
  assert.ok(rec.stops.includes('w1'));
});

test('an abnormal woken exit reports member.failed while a normal reply does not', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  await w.tools.ended('w1', 'ended_without_result');
  assert.equal(rec.failed.length, 0);
  const resumed = await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  assert.equal(resumed.state, 'started');
  await w.tools.ended('w1', 'exit_other');
  assert.equal(rec.failed.length, 1);
  assert.equal(rec.failed[0]!.step, 'beta');
  assert.equal(rec.failed[0]!.session, 'w1');
  assert.equal(rec.failed[0]!.reason, 'exit_other');
  const again = await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  assert.equal(again.state, 'started');
  await w.tools.ended('w1', 'tool_hung');
  assert.equal(rec.failed.length, 2);
  assert.equal(rec.failed[1]!.reason, 'tool_hung');
});

test('dispatch with --resume promotes an awake member and resumes a sleeping woken session', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  const promoted = await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'beta', resume: true });
  assert.deepEqual(promoted, { session: 'w1', step: 'beta', round: 1 });
  assert.equal(rec.resumes.length, 0);
  assert.equal(rec.starts.length, 1);
  assert.match(rec.delivers.at(-1)!.text, /正式轮次 1/);
  await w.tools.ended('w1', 'ended_without_result');
  rec.mailResumes.length = 0;
  rec.delivers.length = 0;
  await w.tools.wake({ wi: w.wi, step: 'gamma', from: 'butler' });
  await w.tools.ended('w2', 'ended_without_result');
  const resumed = await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'gamma', resume: true });
  assert.equal((resumed as { session: string }).session, 'w2');
  assert.equal(rec.resumes.at(-1)!.id, 'w2');
  assert.equal(rec.starts.length, 2);
  assert.ok(rec.delivers.at(-1)!.text.includes('gamma@2'));
  assert.deepEqual(w.guard.ledger(w.wi).at(-1)?.change, {
    kind: 'step.started', step: 'gamma', session: 'w2', model: 'antigravity:gemini-4-neon-low',
  });
});

test('dispatch on a parked or unopened ticket does not take a slot', async t => {
  const w = wakeWorld(t);
  recorder(w);
  await w.start();
  w.guard.slots.setMax('job', 1);
  await w.tools.pause(w.wi);
  assert.equal(w.guard.slots.snapshot().job, 0);
  await assert.rejects(w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'beta' }));
  assert.equal(w.guard.slots.snapshot().job, 0);
  await assert.rejects(w.tools.call(w.owner, '/agent/start', { role: 'step', wi: 'W9', step: 'beta' }), /Run not open/);
  assert.equal(w.guard.slots.snapshot().job, 0);
  await w.guard.slots.acquire('job', 'test/other', AbortSignal.timeout(1000));
  w.guard.slots.release('job', 'test/other');
});

test('an aborted start in the slot queue leaves no waiter and takes no slot', async t => {
  const w = wakeWorld(t);
  recorder(w);
  const slots = w.guard.slots;
  slots.setMax('job', 1);
  await slots.acquire('job', 'test/other');
  const controller = new AbortController();
  const pending = w.tools.call(w.owner, '/run/start', { wi: w.wi }, controller.signal);
  await tick(5);
  assert.deepEqual(slots.waitingJobs('test'), [w.wi]);
  controller.abort(new Error('gone'));
  await assert.rejects(pending, /gone/);
  assert.deepEqual(slots.waitingJobs('test'), []);
  slots.release('job', 'test/other');
  await tick(5);
  assert.equal(slots.snapshot().job, 0);
  assert.equal(w.guard.list().length, 0);
});

test('stop racing a failing brief still stops the other awake members', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.wake({ wi: w.wi, step: 'alpha', from: 'butler' });
  let entered = false;
  let fail!: (error: Error) => void;
  w.options.sessions!.deliver = () => { entered = true; return new Promise((_, reject) => { fail = reject; }); };
  const start = w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'beta' });
  assert.equal(await until(() => entered), true);
  let open!: () => void;
  const held = w.guard.withStep(w.wi, 'w1', () => new Promise<void>(resolve => { open = resolve; }));
  await tick(5);
  fail(new Error('boom'));
  await tick(5);
  const stop = w.tools.call(w.owner, '/run/stop', { wi: w.wi });
  await tick(10);
  open();
  await held;
  const stopped = await Promise.race([stop, tick(500).then(() => 'HANG' as const)]);
  assert.notEqual(stopped, 'HANG');
  assert.equal(w.guard.members(w.wi).woken.alpha?.live, false);
  assert.ok(rec.stops.includes('w1'));
  await assert.rejects(start, /boom/);
});

test('resumed wake keeps the model recorded when the step was first woken', async t => {
  const w = wakeWorld(t);
  const rec = recorder(w);
  await w.start();
  await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  assert.equal(w.guard.members(w.wi).woken.beta?.model, 'claude:model-b');
  await w.tools.ended('w1', 'ended_without_result');
  await w.guard.settings(w.wi, run => ({
    settings: { ...run.settings, step: { beta: { models: ['pi:vendor/new'] } } }, result: 0,
  }));
  const again = await w.tools.wake({ wi: w.wi, step: 'beta', from: 'alpha' });
  assert.equal(again.state, 'started');
  assert.equal(again.session, 'w1');
  assert.equal(rec.resumes.length, 1);
  assert.equal(w.guard.members(w.wi).woken.beta?.model, 'claude:model-b');
});
