// carries: apps/station/src/engine/{runs,routes}.ts, apps/station/src/services.ts, packages/workflow/src/engine/{run,start}.ts, packages/execution/src/station/{connect,ticket-mail}.ts, packages/execution/src/tools/start.ts, packages/messaging/src/{hand-back,directory}.ts, packages/messaging/src/mailbox/index.ts, packages/session/src/service/{pages,turns,handover}.ts
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { saveAgent } from '../../../../test/fixtures/agents.ts';
import { eventually } from '../../../../test/fixtures/teardown.ts';
import { owner } from '../../src/services.ts';
import { dispatch, world as open, type Live, type World } from './run-world.ts';
import { exitWhileBusy } from './step-agents-retry.ts';

const T = { timeout: 120_000 };
const lane = `---
lane: note
format: 1
summary: fixture
acceptance: none
max_rework: 2
done: [{file: artifacts/note.md}]
steps:
  - {id: write, run: session, brief: steps/write.md, access: {files: read-only}}
  - {id: check, run: session, brief: steps/check.md, back: [write]}
---
写好一页。
`;
const files = { 'LANE.md': lane, 'steps/write.md': 'write 的说明。\n', 'steps/check.md': 'check 的说明。\n' };
const idIn = (text: string) => /agent:([0-9a-f-]+)@localhost/.exec(text)![1]!;
const at = (id: string) => `agent:${id}@localhost`;
const results = (it: Live) => it.prompts.filter(text => text.includes(' id=result:'));

function helpers(w: World, wi: string) {
  return {
    wi,
    start: async (from: Live | string, text = '看改动') => idIn(await w.ok(from, 'agent', 'start', '--agent', '主编', '--text', text)),
    write: (from: Live, id: string, text: string) => w.pf(from, 'msg', 'send', '--to', at(id), '--text', text),
    async up(id: string, words: string) {
      await eventually(() => assert.ok(w.latest(id)?.prompts.at(-1)?.includes(words), words));
      return w.latest(id)!;
    },
    async concludes(id: string, text: string, step: Live) {
      const before = results(step).length;
      w.latest(id)!.say(text);
      w.latest(id)!.settle();
      await eventually(() => assert.equal(results(step).length, before + 1));
      assert.ok(results(step).at(-1)!.includes(text));
    },
    waits: async (from: Live, name = '看改动') => assert.match((await w.handoff(from, 'done', '写了。')).stderr, new RegExp(`还在等「${name}」的结论，不能交接。等它来信，或者先停掉它`)),
  };
}
const editor = (w: World) => saveAgent(input => w.services.sessions.agents.change(owner, input), { name: '主编', prompt: '话要短。', callable: true, access: 'allow-all' });

async function run(t: TestContext) {
  const w = await open(t, 'note', files);
  await editor(w);
  await w.ok(await w.session(), 'workflow', 'start', 'note');
  await w.turn('run_1', 'run.opened', async it => {
    assert.match((await w.pf(it, 'agent', 'start', '--agent', '主编', '--text', '看')).stderr, /POST \/agent\/open refused|不能派/);
    await dispatch(w, 'run_1', 'write')(it);
  });
  return { w, ...helpers(w, 'run_1'), again: () => w.turn('run_1', 'run.recovered', dispatch(w, 'run_1', 'write')),
    next: (step: string) => w.turn('run_1', 'step.handed_off', dispatch(w, 'run_1', step)), stop: () => w.ok(undefined, 'workflow', 'stop', 'run_1') };
}

async function ticket(t: TestContext) {
  const w = await open(t, 'note', files), wi = w.ticket();
  await editor(w);
  const call = async (path: string, body: object) => {
    const res = await w.engine.router.dispatch({ method: 'POST', path, body: Buffer.from(JSON.stringify(body)) }, { kind: 'user', profile: 'default' });
    assert.equal(res.status, 200, `${path}: ${Buffer.from(res.body).toString()}`);
  };
  const next = (step: string) => call('/agent/start', { role: 'step', wi, step, resume: true });
  await w.ok(await w.session(), 'submit', wi, '--allow-no-acceptance');
  await w.turn(wi, 'run.opened', () => next('write'));
  return { w, ...helpers(w, wi), next, again: () => next('write'), stop: () => call('/run/stop', { wi }) };
}

type Begun = Awaited<ReturnType<typeof run>> | Awaited<ReturnType<typeof ticket>>;
const say = (w: World, id: string, text: string) => w.services.sessions.deliver(owner, { id, text });
async function wakeCheck({ w, wi }: Begun, step: Live, text = '先看看') {
  await w.ok(step, 'msg', 'send', '--to', at(idIn(/check[^\n]*?agent:\S+/.exec(step.prompts[0]!)![0])), '--text', text);
  return w.step(wi, 'check');
}

for (const [kind, begin] of [['a run', run], ['a ticket', ticket]] as const) {
  test(`the step whose turn it is in ${kind} sends out an agent, and hands off once that has answered`, T, async t => {
    const on = await begin(t), { w, wi, start, write, up, concludes, waits, next } = on, step = await w.step(wi, 'write');
    assert.match(step.prompts[0]!, /pf agent start --agent/);
    const id = await start(step), child = await up(id, '看改动');
    assert.deepEqual([child.access!.files, child.access!.network], ['read-only', 'off']);
    const check = await wakeCheck(on, step);
    assert.match((await w.pf(check, 'agent', 'start', '--agent', '主编', '--text', '看')).stderr, /还没轮到你，不能派/);
    assert.match((await w.pf(id, 'agent', 'start', '--agent', '主编', '--text', '看')).stderr, /不能再派/);
    await waits(step);
    step.settle();
    await concludes(id, '没有问题。', step);
    assert.equal(step.closed, false);
    await say(w, id, '你看了哪些？');
    child.settle();
    assert.equal((await write(step, id, '再看测试')).code, 0);
    await waits(step);
    await up(id, '再看测试');
    await concludes(id, '测试也没问题。', step);
    const { sessionId: heir } = await w.services.sessions.command(owner, { session: w.services.sessions.store.sessions.get(id)!,
      input: { type: 'handover', text: '说明' }, images: [], verify() {}, admitWrite() {} }) as { sessionId: string };
    assert.match((await w.pf(heir, 'agent', 'start', '--agent', '主编', '--text', '看')).stderr, /不能再派/);
    await say(w, heir, '还有呢？');
    assert.equal((await w.handoff(step, 'done', '写了。')).code, 0);

    await next('check');
    const writer = await (async () => { await w.ok(await w.step(wi, 'check'), 'msg', 'send', '--to', at(step.id), '--text', '这句什么意思'); return w.step(wi, 'write'); })();
    assert.match((await write(writer, heir, '再看看')).stderr, /还没轮到你，不能派/);
    const letter = /id=(result:\S+)/.exec(results(step).at(-1)!)![1]!;
    assert.match((await w.pf(writer, 'msg', 'reply', letter, '--text', '再看看')).stderr, /还没轮到你，不能派/);
  });

  test(`stopping ${kind} stops the agents of its step first, and none is left when one is just being opened`, T, async t => {
    const { w, wi, start, up, stop } = await begin(t), step = await w.step(wi, 'write'), id = await start(step);
    await up(id, '看改动');
    const { promise, resolve } = Promise.withResolvers<void>();
    w.held.opening = promise;
    const opening = w.pf(step, 'agent', 'start', '--agent', '主编', '--text', '看测试');
    await new Promise(done => setTimeout(done, 200));
    w.ends.length = 0;
    await stop();
    resolve();
    assert.notEqual((await opening).code, 0);
    assert.deepEqual(w.ends.filter(end => end === id || end === step.id), [id, step.id]);
    assert.deepEqual(w.live.filter(({ prompts }) => prompts.some(text => text.includes('看测试'))), []);
    assert.deepEqual([...w.services.sessions.store.sessions.values()].filter(row => row.startedBy === step.id).map(row => row.id), [id]);
  });

  test(`an agent goes on through a restart, and the step of ${kind} hears it once it is back`, T, async t => {
    const { w, wi, start, up, concludes, waits, again, stop } = await begin(t), id = await start(await w.step(wi, 'write'));
    await up(id, '看改动');
    const restart = async () => {
      w.services.leaveGoOn();
      await w.restart();
      await up(id, '主机刚重启过');
    };
    await restart();
    await again();
    const step = await w.step(wi, 'write');
    await waits(step);
    await concludes(id, '没有问题。', step);
    assert.equal((await w.pf(step, 'msg', 'send', '--to', at(id), '--text', '再看测试')).code, 0);
    await up(id, '再看测试');
    await restart();
    await stop();
    await eventually(() => assert.equal(w.latest(id)!.closed, true));
  });
}

const act = (w: World, id: string, input: { type: string; message?: string; text?: string; streamingBehavior?: string }) => w.services.sessions.command(owner,
  { session: w.services.sessions.store.sessions.get(id)!, input, images: [], verify() {}, admitWrite() {} });
async function stopped(w: World, id: string) {
  const box = `session:${id}` as const;
  await eventually(() => {
    assert.equal(w.latest(id)!.closed, true);
    const task = w.services.mailbox.lettersIn(box).findLast(row => row.task && row.status === 'delivered');
    assert.ok(task && w.services.mailbox.repliedBy(box, task.id));
  });
}

async function interject(w: World, id: string) {
  const { promise, resolve } = Promise.withResolvers<void>();
  w.held.delivering = promise;
  const taken = act(w, id, { type: 'prompt', message: '快一点', streamingBehavior: 'steer' });
  await eventually(() => assert.ok(w.services.sessions.hosts.get(id)!.debug().busy.delivering));
  return { taken, free: resolve };
}

for (const [kind, begin] of [['a run', run], ['a ticket', ticket]] as const) {
  test(`what an agent of ${kind} came to when the host died waits for its step through one more restart`, T, async t => {
    const { w, wi, start, up, again } = await begin(t), id = await start(await w.step(wi, 'write'));
    await up(id, '看改动');
    await w.restart();
    await w.restart();
    await again();
    const step = await w.step(wi, 'write');
    await eventually(() => assert.match(results(step).join(), /主机中途退出，没做完。/));
    assert.equal(results(step).length, 1);
    assert.equal((await w.handoff(step, 'done', '写了。')).code, 0);
  });
}

const limit = '402: You have hit your usage limit.';
const switching = (w: World) => saveAgent(input => w.services.sessions.agents.change(owner, input),
  { name: '换着来', prompt: '看。', callable: true, access: 'allow-all', models: [{ harness: 'pi' }, { harness: 'claude' }] });
async function takenOver(w: World, id: string) {
  await eventually(() => assert.ok(w.services.sessions.store.sessions.get(id)!.handedTo));
  return w.services.sessions.store.sessions.get(id)!.handedTo!;
}

for (const how of ['deleted', 'taken up again'] as const) {
  test(`only the model that took over owes the step an answer, with the session before it ${how}`, T, async t => {
    const { w, wi, write, up, concludes, waits } = await run(t), step = await w.step(wi, 'write');
    await switching(w);
    const id = idIn(await w.ok(step, 'agent', 'start', '--agent', '换着来', '--text', '看改动')), first = await up(id, '看改动');
    assert.equal((await write(step, id, '再看测试')).code, 0);
    first.fail(limit);
    const next = await takenOver(w, id);
    await up(next, '看改动');
    if (how === 'deleted') await w.services.sessions.erase(owner, { id, removeWorktrees: false });
    else await w.services.sessions.patch(owner, { id, archived: false });
    assert.equal(results(step).length, 0);
    await waits(step);
    await concludes(next, '没有问题。', step);
    await waits(step);
    await up(next, '再看测试');
    await concludes(next, '测试也没问题。', step);
    assert.equal((await w.handoff(step, 'done', '写了。')).code, 0);
  });
}

test('a stop waits for the word an agent is just taking, and says so when it cannot stop one', T, async t => {
  const { w, wi, start, up, waits } = await run(t), step = await w.step(wi, 'write'), id = await start(step);
  await up(id, '看改动');
  const { taken, free } = await interject(w, id);
  const failing = w.pf(undefined, 'workflow', 'stop', wi);
  await new Promise(done => setTimeout(done, 200));
  assert.match((await w.pf(step, 'agent', 'start', '--agent', '主编', '--text', '看测试')).stderr, /还没轮到你，不能派/);
  assert.match((await failing).stderr, /「看改动」没停下/);
  assert.deepEqual([w.latest(id)!.closed, step.closed, (await w.show(wi)).state], [false, false, 'running']);
  await waits(step);
  const other = await start(step, '看测试');
  await up(other, '看测试');
  const stopping = w.ok(undefined, 'workflow', 'stop', wi);
  setTimeout(() => free(), 300);
  await Promise.all([taken, stopping]);
  assert.deepEqual([w.latest(id)!.closed, w.latest(other)!.closed, step.closed, (await w.show(wi)).state], [true, true, true, 'stopped']);
});

test('an agent too busy to stop when its step fails is stopped once it can be', T, async t => {
  const { w, wi, start, up } = await run(t), step = await w.step(wi, 'write'), id = await start(step);
  await up(id, '看改动');
  const { taken, free } = await interject(w, id);
  step.exit();
  await eventually(() => assert.equal(w.runs.guard.get(wi).session, undefined), 20_000);
  assert.equal(w.latest(id)!.closed, false);
  free();
  await taken;
  await stopped(w, id);
});

test('two stops at once are one: both fail, and the step may send out agents again', T, async t => {
  const { w, wi, start, up } = await run(t), step = await w.step(wi, 'write'), id = await start(step);
  await up(id, '看改动');
  const { taken, free } = await interject(w, id), stop = () => w.pf(undefined, 'workflow', 'stop', wi), first = stop();
  await new Promise(done => setTimeout(done, 3_000));
  const second = stop();
  assert.match((await first).stderr, /「看改动」没停下/);
  const other = await start(step, '看测试');
  free();
  await taken;
  assert.match((await second).stderr, /「看改动」没停下/);
  assert.deepEqual([w.latest(other)!.closed, step.closed], [false, false]);
});

test('an agent that was too busy to stop keeps the task it gets once the first is answered', T, async t => {
  const { w, wi, start, up, concludes, next, write } = await ticket(t);
  const step = await w.step(wi, 'write');
  const id = await start(step);
  const child = await up(id, '看改动');
  const retry = await exitWhileBusy(t, step, () => interject(w, id), () => next('write'));
  const again = await w.step(wi, 'write');
  await concludes(id, '没有问题。', again);
  assert.equal((await write(again, id, '再看测试')).code, 0);
  await up(id, '再看测试');
  await retry.fire();
  assert.equal(child.closed, false);
  await concludes(id, '测试也没问题。', again);
});

test('an agent that was too busy to stop is stopped while any of the tasks it had then is unanswered', T, async t => {
  const { w, wi, start, up, next, write } = await ticket(t), step = await w.step(wi, 'write'), id = await start(step), child = await up(id, '看改动');
  assert.equal((await write(step, id, '再看测试')).code, 0);
  const { taken, free } = await interject(w, id);
  step.exit();
  await eventually(() => next('write'));
  free();
  await taken;
  child.say('没有问题。');
  child.settle();
  await up(id, '再看测试');
  await stopped(w, id);
});

const startSwitching = async (w: World, step: Live) => idIn(await w.ok(step, 'agent', 'start', '--agent', '换着来', '--text', '看改动'));

test('an agent that was too busy to stop is stopped on the model that took over', T, async t => {
  const { w, wi, up } = await ticket(t);
  const step = await w.step(wi, 'write');
  await switching(w);
  const id = await startSwitching(w, step);
  const first = await up(id, '看改动');
  const { taken, free } = await interject(w, id);
  const { promise: refused, resolve } = Promise.withResolvers<void>();
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (line: string) => {
    if (line.startsWith(`${id}: `)) resolve();
    return write(line);
  });
  step.exit();
  await refused;
  free();
  await taken;
  first.fail(limit);
  const heir = await takenOver(w, id);
  await up(heir, '看改动');
  await stopped(w, heir);
});

test('no other model takes over from an agent that is being stopped, also after an archiving that was refused, and its limit is remembered', T, async t => {
  const { w, wi, up } = await run(t);
  const step = await w.step(wi, 'write');
  await switching(w);
  const id = await startSwitching(w, step);
  const first = await up(id, '看改动');
  const { taken, free } = await interject(w, id);
  const stopping = w.services.stopAgent(id);
  await assert.rejects(w.services.sessions.patch(owner, { id, archived: true }), /稍后再归档/);
  free();
  await taken;
  first.fail(limit, Date.now() + 3_600_000);
  await stopping;
  assert.equal(first.closed, true);
  assert.equal(w.services.sessions.store.sessions.get(id)!.handedTo, undefined);
  const next = await startSwitching(w, step);
  assert.deepEqual([id, next].map(row => w.services.sessions.store.sessions.get(row)!.harness), ['pi', 'claude']);
});

test('a stop waits for an agent that is being archived, and fails when that does', T, async t => {
  const { w, wi, start, up } = await run(t), step = await w.step(wi, 'write'), id = await start(step);
  await up(id, '看改动');
  const { promise, resolve } = Promise.withResolvers<void>();
  w.held.closing = promise;
  const archiving = assert.rejects(w.services.sessions.patch(owner, { id, archived: true }), /10 秒内停止/);
  await eventually(() => assert.equal(w.latest(id)!.closed, true));
  assert.match((await w.pf(undefined, 'workflow', 'stop', wi)).stderr, /「看改动」没停下：.*10 秒内停止/);
  await archiving;
  assert.deepEqual([step.closed, (await w.show(wi)).state], [false, 'running']);
  resolve();
});

test('a step waits for an agent being archived until that has stopped and is answered for', T, async t => {
  const { w, wi, start, up, waits } = await run(t), step = await w.step(wi, 'write'), id = await start(step);
  await up(id, '看改动');
  const { promise, resolve } = Promise.withResolvers<void>();
  w.held.closing = promise;
  const archiving = w.services.sessions.patch(owner, { id, archived: true });
  await eventually(() => assert.equal(w.latest(id)!.closed, true));
  await waits(step);
  const refused = async () => assert.match((await w.pf(step, 'agent', 'stop', at(id))).stderr, /你没有派出去的会话/);
  await refused();
  await w.services.sessions.patch(owner, { id, archived: false });
  await refused();
  await waits(step);
  assert.equal(results(step).length, 0);
  resolve();
  await archiving;
  assert.equal(w.services.sessions.store.sessions.get(id)!.archived, undefined);
  assert.equal(w.services.sessions.rows(owner).sessions.find(row => row.id === id)?.archived, false);
  assert.equal(results(step).length, 1);
  assert.equal((await w.handoff(step, 'done', '写了。')).code, 0);
});

test('a session taken up again after its handover sends no tasks to the agents that went with it', T, async t => {
  const { w, start, up } = await run(t), old = await w.session(), id = await start(old);
  await up(id, '看改动');
  w.latest(id)!.settle();
  const { sessionId: heir } = await act(w, old, { type: 'handover', text: '说明' }) as { sessionId: string };
  assert.equal(w.services.sessions.store.sessions.get(id)!.startedBy, heir);
  await w.services.sessions.patch(owner, { id: old, archived: false });
  await w.ok(old, 'msg', 'send', '--to', at(id), '--text', '顺便问一句');
  await up(id, '顺便问一句');
  assert.equal(w.services.mailbox.lettersIn(`session:${id}`).at(-1)!.task, undefined);
});

test('an agent that could not be archived or deleted still owes its answer', T, async t => {
  const { w, wi, start, up, write, concludes, waits } = await run(t);
  const step = await w.step(wi, 'write');
  const id = await start(step);
  await up(id, '看改动');
  assert.equal((await write(step, id, '再看测试')).code, 0);
  await eventually(() => assert.equal(w.services.mailbox.pending([`session:${id}`]).length, 1));
  const { taken, free } = await interject(w, id);
  await assert.rejects(
    w.services.sessions.patch(owner, { id, archived: true }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 409 && /稍后再归档/.test(error.detail),
  );
  await assert.rejects(
    w.services.sessions.erase(owner, { id, removeWorktrees: false }),
    (error: unknown) => error instanceof PfError && error.httpStatus === 409 && /稍后再删除/.test(error.detail),
  );
  assert.equal(w.services.sessions.store.sessions.get(id)!.archived, undefined);
  assert.equal(w.services.sessions.rows(owner).sessions.find(row => row.id === id)?.archived, false);
  assert.equal(w.latest(id)!.closed, false);
  assert.equal(w.services.sessions.hosts.get(id)!.status().running, true);
  assert.equal(w.services.mailbox.pending([`session:${id}`]).length, 1);
  assert.equal(results(step).length, 0);
  await waits(step);
  free();
  await taken;
  await concludes(id, '没有问题。', step);
  await up(id, '再看测试');
  await concludes(id, '测试也没问题。', step);
  assert.equal((await w.handoff(step, 'done', '写了。')).code, 0);
});

test('an agent still being opened when its step is stopped and goes on in the same session is not left behind', T, async t => {
  const { w, wi, stop } = await run(t), step = await w.step(wi, 'write');
  const { promise, resolve } = Promise.withResolvers<void>();
  w.held.opening = promise;
  const opening = w.pf(step, 'agent', 'start', '--agent', '主编', '--text', '看测试');
  await new Promise(done => setTimeout(done, 200));
  await stop();
  w.held.opening = undefined;
  await w.ok(undefined, 'workflow', 'continue', wi);
  await w.turn(wi, 'run.resumed', dispatch(w, wi, 'write'));
  assert.equal((await w.step(wi, 'write')).id, step.id);
  resolve();
  assert.match((await opening).stderr, /还没轮到你，不能派/);
  assert.deepEqual([...w.services.sessions.store.sessions.values()].filter(row => row.startedBy === step.id), []);
});

test('a step that is only awake writes to none of its agents, gone or not, nor to the user in their place', T, async t => {
  const { w, wi, start, up, concludes, next } = await run(t), step = await w.step(wi, 'write'), ids = [await start(step), await start(step, '看测试')];
  for (const id of ids) {
    await up(id, '看');
    await concludes(id, '没有问题。', step);
  }
  const letters = results(step).map(text => /id=(result:\S+)/.exec(text)![1]!);
  assert.equal((await w.handoff(step, 'done', '写了。')).code, 0);
  await next('check');
  await w.services.sessions.patch(owner, { id: ids[0]!, archived: true });
  await w.services.sessions.erase(owner, { id: ids[1]!, removeWorktrees: false });
  await w.ok(await w.step(wi, 'check'), 'msg', 'send', '--to', at(step.id), '--text', '这句什么意思');
  const writer = await w.step(wi, 'write'), before = w.services.mailbox.ownerInbox({}).length;
  for (const letter of letters) assert.match((await w.pf(writer, 'msg', 'reply', letter, '--text', '再看看')).stderr, /还没轮到你，不能派/);
  assert.equal(w.services.mailbox.ownerInbox({}).length, before);
});

test('an agent the user stops on its page answers all it was given in one letter', T, async t => {
  const { w, wi, start, up, write } = await run(t), step = await w.step(wi, 'write'), id = await start(step);
  await up(id, '看改动');
  for (const text of ['再看测试', '再看文档']) assert.equal((await write(step, id, text)).code, 0);
  await act(w, id, { type: 'abort' });
  await eventually(() => assert.equal(results(step).length, 1));
  assert.equal((await w.handoff(step, 'done', '写了。')).code, 0);
  assert.equal(results(step).length, 1);
  assert.match(results(step)[0]!, /第 3 件：被停止了，没做完。/);
});

test('tasks that were never delivered go with the agent that is stopped, and do not come back', T, async t => {
  const { w, wi, start, write, up } = await run(t), step = await w.step(wi, 'write'), id = await start(step);
  await up(id, '看改动');
  for (const text of ['再看测试', '再看文档']) assert.equal((await write(step, id, text)).code, 0);
  assert.doesNotMatch(await w.ok(step, 'agent', 'stop', at(id)), /没送/);
  assert.equal((await w.handoff(step, 'done', '写了。')).code, 0);
  await w.restart();
  await w.services.sessions.resume(owner, { id });
  await say(w, id, '还在吗？');
  w.latest(id)!.settle();
  await w.turn(wi, 'run.recovered', dispatch(w, wi, 'write'));
  assert.equal((await w.handoff(await w.step(wi, 'write'), 'done', '写了。')).code, 0);
  assert.ok(!w.heard(id).some(text => /再看(测试|文档)/.test(text)), w.heard(id).join('\n'));
});

for (const [how, words] of [['archived', '会话已归档，没做完。'], ['deleted', '会话已删除，没做完。'], ['out of reach', '任务没送进去：']] as const) {
  test(`a step that waits for an agent that is ${how} is told, and hands off`, T, async t => {
    const { w, wi, start, write, up } = await run(t), step = await w.step(wi, 'write'), id = await start(step);
    await up(id, '看改动');
    if (how === 'out of reach') {
      await write(step, id, '再看测试');
      w.held.broken = id;
      w.latest(id)!.exit();
    }
    step.settle();
    if (how === 'archived') await w.services.sessions.patch(owner, { id, archived: true });
    if (how === 'deleted') await w.services.sessions.erase(owner, { id, removeWorktrees: false });
    await eventually(() => assert.match(step.prompts.at(-1)!, new RegExp(words)));
    assert.equal((await w.handoff(step, 'done', '写了。')).code, 0);
  });
}

for (const first of ['letter', 'handoff'] as const) {
  test(`a letter and a handoff at once, the ${first} first, leave no task without an answer behind`, T, async t => {
    const { w, wi, start, write, up, concludes } = await run(t), step = await w.step(wi, 'write'), id = await start(step);
    await up(id, '看改动');
    await concludes(id, '没有问题。', step);
    const acts = { letter: () => write(step, id, '再看测试'), handoff: () => w.handoff(step, 'done', '写了。') };
    const one = acts[first](), other = acts[first === 'letter' ? 'handoff' : 'letter'](), codes = await Promise.all([one, other]);
    assert.equal(codes.filter(({ code }) => code === 0).length, 1, codes.map(({ stderr }) => stderr).join('\n'));
  });
}

test('archiving a step agent with a queued task hands back both tasks once after exit', T, async t => {
  const { w, wi, start, up, write } = await run(t);
  const step = await w.step(wi, 'write');
  const id = await start(step);
  const child = await up(id, '看改动');
  child.say('看到一半');
  assert.equal((await write(step, id, '再看测试')).code, 0);
  await eventually(() => assert.equal(w.services.mailbox.pending([`session:${id}`]).length, 1));
  const closing = Promise.withResolvers<void>();
  w.held.closing = closing.promise;
  const archiving = w.services.sessions.patch(owner, { id, archived: true });
  try {
    await eventually(() => assert.equal(child.closed, true));
    assert.equal(results(step).length, 0);
  } finally {
    w.held.closing = undefined;
    closing.resolve();
  }
  await archiving;
  await eventually(() => assert.equal(results(step).length, 1));
  const answer = results(step)[0]!;
  assert.match(answer, /第 1 件：会话已归档，没做完。[\s\S]*看到一半/);
  assert.match(answer, /第 2 件：会话已归档，没做完。/);
  assert.equal(w.services.sessions.store.sessions.get(id)!.archived, true);
  assert.equal((await w.handoff(step, 'done', '写了。')).code, 0);
  assert.equal(results(step).length, 1);
});

test('archiving a step agent that misses the stop timeout keeps it unarchived, hands back at most once, and delivers queued work after exit', T, async t => {
  const { w, wi, start, up, write, concludes } = await run(t);
  const step = await w.step(wi, 'write');
  const id = await start(step);
  const child = await up(id, '看改动');
  child.say('写到一半');
  assert.equal((await write(step, id, '再看测试')).code, 0);
  await eventually(() => assert.equal(w.services.mailbox.pending([`session:${id}`]).length, 1));
  const closing = Promise.withResolvers<void>();
  w.held.closing = closing.promise;
  try {
    await assert.rejects(
      w.services.sessions.patch(owner, { id, archived: true }),
      (error: unknown) => error instanceof PfError && error.httpStatus === 504 && /10 秒内停止/.test(error.detail),
    );
    assert.equal(child.closed, true);
    assert.equal(w.services.sessions.hosts.get(id)!.status().running, false);
    assert.equal(w.services.sessions.store.sessions.get(id)!.archived, undefined);
    assert.equal(w.services.sessions.rows(owner).sessions.find(row => row.id === id)?.archived, false);
    await eventually(() => assert.equal(results(step).length, 1));
    const firstAnswer = results(step)[0]!;
    assert.match(firstAnswer, /被停止了，没做完。[\s\S]*写到一半/);
    assert.doesNotMatch(firstAnswer, /第 2 件|做完了/);
    assert.equal(w.services.mailbox.pending([`session:${id}`]).length, 1);
  } finally {
    w.held.closing = undefined;
    closing.resolve();
  }
  await up(id, '再看测试');
  assert.equal(results(step).length, 1);
  await concludes(id, '测试也没问题。', step);
  assert.equal(results(step).length, 2);
  assert.equal((await w.handoff(step, 'done', '写了。')).code, 0);
});

test('a step agent switching models still counts as running in sessionNow and the session list', T, async t => {
  const { w, wi, up, concludes, waits } = await run(t);
  const step = await w.step(wi, 'write');
  await switching(w);
  const id = await startSwitching(w, step);
  const first = await up(id, '看改动');
  const opening = Promise.withResolvers<void>();
  w.held.opening = opening.promise;
  try {
    first.fail(limit);
    await eventually(() => assert.equal(w.services.sessions.switching(id), true));
    assert.equal(w.services.sessions.hosts.get(id)!.status().running, false);
    assert.equal(w.services.sessions.rows(owner).runningSessionIds.includes(id), true);
    w.services.handBackAll();
    await w.services.mailbox.flush(`session:${step.id}`);
    const delivered = w.services.mailbox.lettersIn(`session:${id}`).findLast(row => row.task && row.status === 'delivered')!;
    assert.equal(w.services.mailbox.repliedBy(`session:${id}`, delivered.id), false);
    assert.equal(results(step).length, 0);
    await waits(step);
  } finally {
    w.held.opening = undefined;
    opening.resolve();
  }
  const next = await takenOver(w, id);
  await up(next, '看改动');
  await concludes(next, '没有问题。', step);
  assert.equal(results(step).length, 1);
  assert.equal((await w.handoff(step, 'done', '写了。')).code, 0);
});

test('mail arriving while an ordinary session is archiving goes to the owner instead of the session', T, async t => {
  const w = await open(t, 'note', files);
  const target = await w.session('收信会话');
  const writer = await w.session('写信会话');
  await say(w, target, '先别退');
  await eventually(() => assert.equal(w.services.sessions.hosts.get(target)!.status().running, true));
  const closing = Promise.withResolvers<void>();
  w.held.closing = closing.promise;
  const archiving = w.services.sessions.patch(owner, { id: target, archived: true });
  try {
    await eventually(() => assert.equal(w.latest(target)!.closed, true));
    await w.ok(writer, 'msg', 'send', '--to', at(target), '--text', '归档途中来的信');
  } finally {
    w.held.closing = undefined;
    closing.resolve();
  }
  await archiving;
  const inbox = () => w.services.mailbox.local({ kind: 'user' }).inbox();
  await eventually(async () => assert.ok((await inbox()).some(mail => mail.text === '归档途中来的信')));
  const routed = (await inbox()).find(mail => mail.text === '归档途中来的信')!;
  assert.equal(routed.was?.address, `session:${target}`);
  assert.deepEqual(w.heard(target), ['先别退']);
  assert.equal(w.live.filter(live => live.id === target).length, 1);
});
