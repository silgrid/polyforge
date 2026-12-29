// carries: apps/station/src/services.ts packages/messaging/src/hand-back.ts packages/messaging/src/mailbox/index.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { owner } from '../../src/services.ts';
import { agentWorld } from './agent-world.ts';

const afterBackground = 2_300;

test('the last answer goes back once and wakes the session that asked; its next letters are answered one by one', { timeout: 30_000 }, async t => {
  const { services, session, start, ask, latest, results, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--agent', 'review', '--text', '看改动'), child = latest(id);
  child.say('先看改动。');
  child.say('没有问题。');
  child.settle();
  await eventually(() => assert.deepEqual(results(parent), ['没有问题。']));
  assert.equal(services.sessions.hosts.get(parent)!.status().running, true);
  latest(parent).settle();
  await ask(parent, id, '再看测试');
  await ask(parent, id, '再看文档');
  assert.equal(child.prompts.length, 2, 'the second one waits its turn');
  child.say('测试没问题。');
  child.settle();
  await eventually(() => assert.deepEqual(results(parent), ['没有问题。', '测试没问题。']));
  latest(parent).settle();
  await eventually(() => assert.match(child.prompts.at(-1)!, /再看文档/));
  child.settle();
  await eventually(() => assert.deepEqual(results(parent).slice(2), ['做完了，没有写结论。']));
});

test("what the user says to a started session is not handed back, nor what it answered by itself", { timeout: 30_000 }, async t => {
  const { services, session, start, ask, pf, latest, results, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--agent', 'review', '--text', '看改动'), child = latest(id);
  child.say('没有问题。');
  child.settle();
  await eventually(() => assert.equal(results(parent).length, 1));
  latest(parent).settle();
  await services.sessions.deliver(owner, { id, text: '你看了哪些文件？' });
  child.say('三个。');
  child.settle();
  await ask(parent, id, '再看测试');
  const letter = /^\[local message id=(\S+)/.exec(child.prompts.at(-1)!)![1]!;
  assert.equal((await pf(id, ['msg', 'reply', letter, '--text', '自己回的'])).code, 0);
  child.say('没有问题。');
  child.settle();
  await delay(100);
  assert.equal(results(parent).length, 1);
  assert.ok(latest(parent).prompts.some(text => text.includes('自己回的')));
});

test('an answer waits for the work left in the background', { timeout: 30_000 }, async t => {
  const { session, start, latest, results } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--harness', 'codex', '--text', '跑测试'), child = latest(id);
  child.background('running');
  child.say('测试在后台跑。');
  child.settle();
  await delay(100);
  assert.deepEqual(results(parent), []);
  child.background('completed');
  await delay(afterBackground);
  assert.deepEqual(results(parent), ['测试在后台跑。']);
});

test('background work that just ended is never called unfinished: the turn that reports it hands back', { timeout: 30_000 }, async t => {
  const { services, session, start, latest, results, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--harness', 'claude', '--text', '跑测试'), child = latest(id);
  child.background('running');
  child.say('测试在后台跑。');
  child.settle();
  child.background('completed');
  await services.reconcile();
  await delay(100);
  assert.deepEqual(results(parent), []);
  child.turn();
  await delay(afterBackground);
  assert.deepEqual(results(parent), []);
  child.say('12 条都过了。');
  child.settle();
  await eventually(() => assert.deepEqual(results(parent), ['12 条都过了。']));
});

test('a session that was stopped or whose harness died says so, with what it had written', { timeout: 30_000 }, async t => {
  const { services, session, start, ask, latest, results, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--agent', 'review', '--text', '看改动');
  latest(id).say('写到一半');
  await services.sessions.hosts.get(id)!.abort();
  await eventually(() => assert.deepEqual(results(parent), ['被停止了，没做完。\n\n停下前写到：\n\n写到一半']));
  latest(parent).settle();
  await ask(parent, id, '接着看');
  latest(id).crash();
  await eventually(() => assert.match(results(parent)[1] ?? '', /^出错停下了：.+$/));
  latest(parent).settle();
  await ask(parent, id, '再来');
  latest(id).say('没有问题。');
  latest(id).settle();
  await eventually(() => assert.deepEqual(results(parent).slice(2), ['没有问题。']));
});

test('a host that dies in the middle says so once, however often it reconciles', { timeout: 30_000 }, async t => {
  const { session, start, latest, results, restart, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--harness', 'codex', '--text', '跑测试');
  latest(id).say('先装依赖。');
  const services = await restart();
  await eventually(() => assert.deepEqual(results(parent), ['主机中途退出，没做完。\n\n停下前写到：\n\n先装依赖。']));
  latest(parent).settle();
  await services.reconcile();
  await restart();
  await delay(100);
  assert.equal(results(parent).length, 1);
});

test('background work cut by a dead host is handed back once: the last answer', { timeout: 30_000 }, async t => {
  const { session, start, latest, results, restart, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--harness', 'codex', '--text', '跑测试');
  latest(id).background('running');
  latest(id).say('测试在后台跑。');
  latest(id).settle();
  await restart();
  await eventually(() => assert.deepEqual(results(parent), ['测试在后台跑。']));
  await restart();
  await delay(100);
  assert.equal(results(parent).length, 1);
});

test('after a planned update a session not told to go on yet is left alone until it is', { timeout: 30_000 }, async t => {
  const { services, session, start, latest, results, restart, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--agent', 'review', '--text', '看改动');
  services.leaveGoOn();
  const next = await restart({ stop: true, ready: services => services.mailbox.hold(id) });
  await delay(100);
  assert.deepEqual(results(parent), []);
  next.mailbox.resume(id);
  await eventually(() => assert.match(latest(id).prompts.at(-1)!, /主机刚重启过/));
  latest(id).say('没有问题。');
  latest(id).settle();
  await eventually(() => assert.deepEqual(results(parent), ['没有问题。']));
});

test('after a planned update only the final answer goes back', { timeout: 30_000 }, async t => {
  const { services, session, start, latest, results, restart, eventually } = await agentWorld(t);
  const parent = await session(), answering = await start(parent, '--agent', 'review', '--text', '看改动'), waiting = await start(parent, '--harness', 'codex', '--text', '跑测试');
  latest(answering).say('看到一半');
  latest(waiting).background('running');
  latest(waiting).say('测试在后台跑。');
  latest(waiting).settle();
  services.leaveGoOn();
  await restart({ stop: true });
  await delay(afterBackground);
  assert.deepEqual(results(parent), []);
  for (const [id, text] of [[answering, '没有问题。'], [waiting, '12 条都过了。']] as const) {
    assert.match(latest(id).prompts.at(-1)!, /主机刚重启过/);
    latest(id).say(text);
    latest(id).settle();
    await eventually(() => assert.equal(results(parent).at(-1), text));
    latest(parent).settle();
  }
  assert.equal(results(parent).length, 2);
});

test('an archived session gets no result, and once it is back the next start brings the answer', { timeout: 30_000 }, async t => {
  const { services, session, start, latest, results, restart, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--agent', 'review', '--text', '看改动'), { store } = services.sessions;
  store.update(store.sessions.get(parent)!, { archived: true });
  latest(id).say('没有问题。');
  latest(id).settle();
  await delay(100);
  assert.deepEqual([results(parent), services.mailbox.lettersIn('user:owner@localhost').length], [[], 0]);
  store.update(store.sessions.get(parent)!, { archived: undefined });
  await restart();
  await eventually(() => assert.deepEqual(results(parent), ['没有问题。']));
});
