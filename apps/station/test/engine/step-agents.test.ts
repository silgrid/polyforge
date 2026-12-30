// carries: apps/station/src/engine/{runs,routes}.ts, apps/station/src/services.ts, packages/workflow/src/engine/{run,start}.ts, packages/execution/src/station/{connect,ticket-mail}.ts, packages/execution/src/tools/start.ts, packages/messaging/src/{hand-back,directory}.ts, packages/messaging/src/mailbox/index.ts, packages/session/src/service/{pages,turns,handover}.ts
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { saveAgent } from '../../../../test/fixtures/agents.ts';
import { eventually } from '../../../../test/fixtures/teardown.ts';
import { owner } from '../../src/services.ts';
import { dispatch, world as open, type Live, type World } from './run-world.ts';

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
    start: async (from: Live, text = '看改动') => idIn(await w.ok(from, 'agent', 'start', '--agent', '主编', '--text', text)),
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
  const item = { id: 'wi_local', project: 'note', slug: 'note#1', bundle_name: 'note', seq: 1, status: 'ready', goal: 'test', attrs: {} };
  const w = await open(t, 'note', files, {}, (uri, body) => uri.includes('/ready-queue') ? { items: [item] }
    : uri.endsWith('/session-verify') ? { matches: true, status: 'running' }
    : uri.endsWith('/claim') ? { claim: { repos: [] }, work_item: { ...item, lane_pin: JSON.parse(body).lane_pin } }
    : uri.includes('/work-items/') ? item : { items: [], machines: [], notes: [], followups: [] });
  await editor(w);
  const call = async (path: string, body: object) => {
    const res = await w.engine.router.dispatch({ method: 'POST', path, body: Buffer.from(JSON.stringify(body)) }, { kind: 'user', profile: 'default' });
    assert.equal(res.status, 200, `${path}: ${Buffer.from(res.body).toString()}`);
  };
  const next = (step: string) => call('/agent/start', { role: 'step', wi: item.id, step, resume: true });
  await call(`/jobs/${encodeURIComponent(item.slug)}/claim`, {});
  await call('/run/start', { wi: item.slug });
  await next('write');
  return { w, ...helpers(w, item.id), next, again: () => next('write'), stop: () => call('/run/stop', { wi: item.id }) };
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
      await w.services.catchUp();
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

for (const [how, words] of [['archived', '被归档了'], ['deleted', '被删掉了'], ['out of reach', '没送进去']] as const) {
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
