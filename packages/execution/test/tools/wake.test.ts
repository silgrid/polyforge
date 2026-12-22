import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { LANE_FORMAT, type LaneHeader } from '@polyforge/contract';
import { save, world } from './world.ts';

const header: LaneHeader = { format: LANE_FORMAT, summary: 'Wake', lane: 'wake', steps: [
  { id: 'alpha', run: 'session', brief: 'alpha.md' },
  { id: 'beta', run: 'session', brief: 'beta.md' },
  { id: 'gamma', run: 'session', brief: 'gamma.md', access: { network: 'open' } },
  { id: 'sync', run: 'tool:sync' },
] };
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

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
    mailResumes: [] as { id: string; kind?: string; preface?: string }[],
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
  mailbox.resume = async (id, kind, _onBoundary, preface) => { rec.mailResumes.push({ id, kind, preface }); };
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
  assert.ok(text.includes('## 成员地址'));
  assert.ok(text.includes(`| alpha | agent:${members.agents.alpha}@localhost | Alpha：写实现 |`));
  assert.ok(text.includes(`| beta | agent:${members.agents.beta}@localhost | Beta：独立检查 |`));
  assert.ok(text.includes(`| gamma | agent:${members.agents.gamma}@localhost | gamma |`));
  assert.ok(text.includes(`| butler | agent:${members.butler}@localhost | 票管家 |`));
  assert.deepEqual(rec.holds, ['w1']);
  assert.deepEqual(rec.mailResumes, [{ id: 'w1', kind: 'ordinary', preface: undefined }]);
  const book = w.tools.addressBook(w.wi);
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
    { id: 'w1', kind: 'ordinary', preface: undefined },
    { id: 'w1', kind: 'ordinary', preface: '还没轮到你' },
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

test('wake resumes the previous session with the mail preface, and falls back to a new conversation when resume fails', async t => {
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
  assert.deepEqual(rec.mailResumes, [{ id: 'w1', kind: 'ordinary', preface: '还没轮到你' }]);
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
  assert.equal(rec.expired.length, 0);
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
  assert.equal(rec.expired.length, 0);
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
