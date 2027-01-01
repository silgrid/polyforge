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

test("what the user says to a started session is not handed back, and its own reply to the task is handed back once", { timeout: 30_000 }, async t => {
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
  latest(parent).settle();
  await delay(100);
  assert.deepEqual(results(parent), ['没有问题。', '自己回的']);
});

test('a started session that replies to its task twice sends two result letters; parent can answer one, and other letters keep their ids', { timeout: 30_000 }, async t => {
  const { session, start, pf, latest, results, eventually } = await agentWorld(t);
  const parent = await session();
  const other = await session('claude', '别的会话');
  const id = await start(parent, '--agent', 'review', '--text', '看改动');
  const child = latest(id);
  const task = /^\[local message id=(\S+)/.exec(child.prompts[0]!)![1]!;
  const receive = async (words: string) => {
    await eventually(() => assert.ok(latest(parent).prompts.some(text => text.includes(words))));
    latest(parent).settle();
  };
  assert.equal((await pf(id, ['msg', 'send', '--to', `agent:${parent}@localhost`, '--text', '中途问一句'])).code, 0);
  await receive('中途问一句');
  assert.equal((await pf(other, ['msg', 'send', '--to', `agent:${parent}@localhost`, '--text', '别的会话的话'])).code, 0);
  await receive('别的会话的话');
  const first = await pf(id, ['msg', 'reply', task, '--text', '第一封结论']);
  const second = await pf(id, ['msg', 'reply', task, '--text', '第二封结论']);
  assert.deepEqual([first.code, second.code], [0, 0]);
  await receive('第一封结论');
  await receive('第二封结论');
  const idOf = (words: string) => /^\[local message id=(\S+)/.exec(latest(parent).prompts.find(text => text.includes(words))!)![1]!;
  const firstId = idOf('第一封结论');
  const secondId = idOf('第二封结论');
  assert.match(first.stdout, new RegExp(`^sent ${firstId} `));
  assert.match(second.stdout, new RegExp(`^sent ${secondId} `));
  assert.match(firstId, /^result:/);
  assert.match(secondId, /^result:/);
  assert.notEqual(firstId, secondId);
  assert.doesNotMatch(idOf('中途问一句'), /^result:/);
  assert.doesNotMatch(idOf('别的会话的话'), /^result:/);
  child.say('已回复。');
  child.settle();
  await eventually(() => assert.ok(child.prompts.some(text => text.includes('对方没有回'))));
  child.settle();
  await delay(100);
  assert.deepEqual(results(parent), ['第一封结论', '第二封结论']);
  assert.equal((await pf(parent, ['msg', 'reply', secondId, '--text', '再看测试'])).code, 0);
  await eventually(() => assert.ok(child.prompts.some(text => text.includes('再看测试'))));
});

test('what the user or another session asks while the task waits is never its result', { timeout: 30_000 }, async t => {
  const { services, session, start, ask, latest, results } = await agentWorld(t);
  const parent = await session(), other = await session('claude', '别的会话'), id = await start(parent, '--harness', 'codex', '--text', '跑测试'), child = latest(id);
  child.background('running');
  child.say('测试在后台跑。');
  child.settle();
  await ask(other, id, '现在几点');
  child.say('三点。');
  child.settle();
  await services.sessions.deliver(owner, { id, text: '讲个笑话' });
  await services.sessions.hosts.get(id)!.abort();
  await services.sessions.deliver(owner, { id, text: '我家 wifi 密码是多少' });
  child.say('你的密码是 1234。');
  child.background('completed');
  child.settle();
  await delay(100);
  assert.deepEqual(results(parent), []);
  await delay(afterBackground);
  assert.deepEqual(results(parent), ['测试在后台跑。']);
});

test('words the user puts into the running turn leave it the turn of the task', { timeout: 30_000 }, async t => {
  const { session, start, latest, results, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--harness', 'claude', '--text', '看改动'), child = latest(id);
  child.say('先看一半。');
  child.raw({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: '也看测试' }] } });
  child.say('都没问题。');
  child.settle();
  await eventually(() => assert.deepEqual(results(parent), ['都没问题。']));
});

test('a follow-up sent while the first task waits for the background comes back with it: the last answer of each', { timeout: 30_000 }, async t => {
  const { session, start, ask, latest, results, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--harness', 'claude', '--text', '跑测试'), child = latest(id);
  child.background('running');
  child.say('先装依赖。');
  child.say('测试在后台跑。');
  child.settle();
  await ask(parent, id, '再看文档');
  child.say('文档第 3 节写错了。');
  child.settle();
  await delay(100);
  assert.deepEqual(results(parent), []);
  child.background('completed');
  child.turn();
  child.say('12 条都过了。');
  child.settle();
  await eventually(() => assert.deepEqual(results(parent), ['测试在后台跑。\n\n文档第 3 节写错了。\n\n12 条都过了。']));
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

test('background work that ends inside the turn leaves the result to the turn that reports it, or to a wait when none comes', { timeout: 30_000 }, async t => {
  const { session, start, ask, latest, results, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--harness', 'claude', '--text', '跑测试'), child = latest(id);
  child.background('running');
  child.say('测试在后台跑，等它结束我再给结论。');
  child.background('completed');
  child.settle();
  child.settle();
  await delay(100);
  assert.deepEqual(results(parent), [], 'a harness may tell the end of a turn twice');
  child.turn();
  child.say('11 条过，1 条挂。');
  child.settle();
  await eventually(() => assert.deepEqual(results(parent), ['11 条过，1 条挂。']));
  latest(parent).settle();
  await ask(parent, id, '再跑一次');
  child.background('running');
  child.background('completed');
  child.say('都过了。');
  child.settle();
  await delay(afterBackground);
  assert.deepEqual(results(parent).slice(1), ['都过了。']);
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

test('a started session archived or deleted on its own was stopped, also when only its background work was left', { timeout: 30_000 }, async t => {
  const { services, session, start, latest, results, eventually } = await agentWorld(t);
  const parent = await session(), { sessions } = services;
  const archive = (id: string) => sessions.patch(owner, { id, archived: true }), erase = (id: string) => sessions.erase(owner, { id, removeWorktrees: false });
  let told = 0;
  for (const [waits, end] of [[false, archive], [true, archive], [false, erase], [true, erase]] as const) {
    const id = await start(parent, '--harness', 'codex', '--text', '跑测试'), child = latest(id);
    if (waits) child.background('running');
    child.say('写到一半');
    if (waits) child.settle();
    await end(id);
    await eventually(() => assert.deepEqual(results(parent).slice(told), ['被停止了，没做完。\n\n停下前写到：\n\n写到一半']));
    told++;
    latest(parent).settle();
  }
});

test('a harness that dies while only its background work was left says so', { timeout: 30_000 }, async t => {
  const { session, start, latest, results, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--harness', 'codex', '--text', '跑测试');
  latest(id).background('running');
  latest(id).say('测试在后台跑。');
  latest(id).settle();
  latest(id).crash();
  await eventually(() => assert.deepEqual(results(parent), ['出错停下了：它的进程退出了，后台任务没做完。\n\n停下前写到：\n\n测试在后台跑。']));
});

test('a stop the harness refused leaves the answer that follows as it is', { timeout: 30_000 }, async t => {
  const { session, start, latest, results, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--harness', 'claude', '--text', '看改动'), child = latest(id);
  child.raw({ type: 'prompt_error', errorMessage: 'Claude 拒绝了停止请求。' });
  child.say('没有问题。');
  child.settle();
  await eventually(() => assert.deepEqual(results(parent), ['没有问题。']));
});

test('what cut the task is told even when the user or another session speaks to it first', { timeout: 30_000 }, async t => {
  const { session, start, ask, latest, results, restart, eventually } = await agentWorld(t);
  const parent = await session(), other = await session('claude', '别的会话');
  const asked = await start(parent, '--agent', 'review', '--text', '看改动'), written = await start(parent, '--harness', 'codex', '--text', '跑测试');
  latest(asked).say('看到一半');
  latest(written).say('先装依赖。');
  void ask(other, written, '现在几点');
  await delay(100);
  await restart({ ready: async next => {
    await next.sessions.resume(owner, { id: asked });
    await next.sessions.deliver(owner, { id: asked, text: '在吗' });
  } });
  for (const [id, text, before] of [[asked, '在。', '看到一半'], [written, '三点。', '先装依赖。']] as const) {
    await eventually(() => assert.equal(latest(id).prompts.length, 1));
    latest(id).say(text);
    latest(id).settle();
    await eventually(() => assert.equal(results(parent).at(-1), `主机中途退出，没做完。\n\n停下前写到：\n\n${before}`));
    latest(parent).settle();
  }
  assert.equal(results(parent).length, 2);
});

test('a task stopped by archiving is told once both sessions are back and speak, and no later start calls it a host that died', { timeout: 30_000 }, async t => {
  const { services, session, start, latest, results, restart, eventually } = await agentWorld(t);
  const parent = await session(), left = await start(parent, '--agent', 'review', '--text', '看改动'), back = await start(parent, '--harness', 'codex', '--text', '跑测试');
  latest(left).say('写到一半');
  latest(back).say('先装依赖。');
  await services.sessions.patch(owner, { id: parent, archived: true });
  for (const id of [parent, back]) await services.sessions.patch(owner, { id, archived: false });
  await services.sessions.deliver(owner, { id: back, text: '我随口问一句' });
  latest(back).say('随口答。');
  latest(back).settle();
  await eventually(() => assert.deepEqual(results(parent), ['被停止了，没做完。\n\n停下前写到：\n\n先装依赖。']));
  latest(parent).settle();
  await restart();
  await delay(100);
  assert.equal(results(parent).length, 1);
});

test('what its starter stops is not handed back again: the command gives the last words, and the next task is answered alone', { timeout: 30_000 }, async t => {
  const { services, session, start, ask, pf, latest, results, restart, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--harness', 'codex', '--text', '跑测试');
  const stop = async () => JSON.parse((await pf(parent, ['agent', 'stop', id, '--json'])).stdout);
  latest(id).background('running');
  latest(id).say('测试在后台跑。');
  assert.deepEqual(await stop(), { address: `agent:${id}@localhost`, session: id, name: '跑测试', stopped: true, text: '测试在后台跑。' });
  assert.equal(services.sessions.hosts.get(id)!.status().background, undefined);
  await ask(parent, id, '再跑一次');
  latest(id).background('running');
  latest(id).say('还在后台跑。');
  latest(id).settle();
  assert.deepEqual([(await stop()).stopped, (await stop()).stopped], [true, false], 'background work alone is stopped too');
  latest(parent).settle();
  await delay(afterBackground);
  assert.deepEqual(results(parent), []);
  await ask(parent, id, '只看文档');
  latest(id).say('文档没问题。');
  latest(id).settle();
  await eventually(() => assert.deepEqual(results(parent), ['文档没问题。']));
  assert.deepEqual(await stop(), { address: `agent:${id}@localhost`, session: id, name: '跑测试', stopped: false, text: '文档没问题。' });
  latest(parent).settle();
  await restart();
  await delay(100);
  assert.equal(results(parent).length, 1);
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

test('background work ended by an orderly stop of the host is no failure: the last answer goes back after the start', { timeout: 30_000 }, async t => {
  const { session, start, latest, results, restart, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--harness', 'codex', '--text', '跑测试');
  latest(id).background('running');
  latest(id).say('测试在后台跑。');
  latest(id).settle();
  await restart({ stop: true });
  await eventually(() => assert.deepEqual(results(parent), ['测试在后台跑。']));
});

test('two tasks answered together say which of them was cut off', { timeout: 30_000 }, async t => {
  const { session, start, ask, latest, results, restart, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--harness', 'codex', '--text', '看改动');
  latest(id).say('看到一半');
  void ask(parent, id, '再看文档');
  await delay(100);
  await restart();
  await eventually(() => assert.match(latest(id).prompts.at(-1)!, /再看文档/));
  latest(id).say('文档没问题。');
  latest(id).settle();
  await eventually(() => assert.deepEqual(results(parent), ['第 1 件：主机中途退出，没做完。\n\n停下前写到：\n\n看到一半\n\n第 2 件：文档没问题。']));
});

test('a stop in a workspace of a project brings no letter either, and one right after the background work ended still stops', { timeout: 30_000 }, async t => {
  const { services, session, start, ask, pf, latest, results } = await agentWorld(t);
  services.hubs.set('default', { projectOf: () => 'p', directory: () => ({}), guard: { list: () => [], members: () => ({ agents: {}, woken: {} }), ledger: () => [], view: () => undefined },
    claims: { sessionID: () => undefined } } as never);
  const parent = await session(), id = await start(parent, '--harness', 'claude', '--text', '跑测试');
  const stop = async () => JSON.parse((await pf(parent, ['agent', 'stop', id, '--json'])).stdout).stopped;
  latest(id).say('写到一半');
  assert.equal(await stop(), true);
  await ask(parent, id, '再跑一次');
  const child = latest(id);
  child.background('running');
  child.say('测试在后台跑。');
  child.settle();
  child.background('completed');
  assert.deepEqual([await stop(), await stop()], [true, false]);
  child.turn();
  assert.equal(services.sessions.hosts.get(id)!.status().running, false, 'the harness is gone and opens no turn');
  await delay(afterBackground);
  assert.deepEqual(results(parent), []);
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

test('a task finished after a planned update is not called cut off when another was waiting behind it', { timeout: 30_000 }, async t => {
  const { services, session, start, ask, latest, results, restart, eventually } = await agentWorld(t);
  const parent = await session(), id = await start(parent, '--harness', 'codex', '--text', '看改动');
  latest(id).say('看到一半。');
  void ask(parent, id, '再看文档');
  await delay(100);
  services.leaveGoOn();
  await restart({ stop: true });
  for (const [letter, text] of [[/主机刚重启过/, '改动也看完了，没有问题。'], [/再看文档/, '文档没问题。']] as const) {
    await eventually(() => assert.match(latest(id).prompts.at(-1)!, letter));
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

test('a turn cut off at the output limit reports truncation instead of empty completion and accepts a follow-up to continue', { timeout: 30_000 }, async t => {
  const { session, start, ask, latest, results, eventually } = await agentWorld(t);
  const parent = await session();
  const id = await start(parent, '--harness', 'pi', '--text', '写方案');
  const child = latest(id);
  child.raw({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '想太长了' }] } });
  child.settle({ truncated: true });
  await eventually(() => assert.deepEqual(results(parent), ['没做完：输出到上限被截断，可以回信让它接着做。']));
  latest(parent).settle();

  await ask(parent, id, '从刚才停下的地方接着写');
  child.say('写到一半的方案');
  child.settle({ truncated: true });
  await eventually(() => assert.deepEqual(results(parent).slice(1), [
    '没做完：输出到上限被截断，可以回信让它接着做。\n\n停下前写到：\n\n写到一半的方案',
  ]));
  latest(parent).settle();

  await ask(parent, id, '把后半段补完');
  child.say('后半段也写完了。');
  child.settle();
  await eventually(() => assert.deepEqual(results(parent).slice(2), ['后半段也写完了。']));
});

test('a truncation recorded in history survives a host restart when handing back', { timeout: 30_000 }, async t => {
  const { services, session, start, latest, results, restart, eventually } = await agentWorld(t);
  const parent = await session();
  const empty = await start(parent, '--harness', 'pi', '--text', '写方案');
  const partial = await start(parent, '--harness', 'pi', '--text', '改代码');
  const { store } = services.sessions;
  store.update(store.sessions.get(parent)!, { archived: true });
  const notice = {
    role: 'custom', customType: 'polyforge.turn-error-notification',
    content: [{ type: 'text', text: '没做完：输出到上限被截断。说一声「继续」就接着做。' }], display: true,
  };
  latest(empty).raw({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '想太长了' }] } });
  latest(empty).raw({ type: 'message_end', message: notice });
  latest(empty).settle({ truncated: true });
  latest(partial).say('写到一半的代码');
  latest(partial).raw({ type: 'message_end', message: notice });
  latest(partial).settle({ truncated: true });
  await eventually(() => assert.equal(services.sessions.hosts.get(empty)!.status().running, false));
  await eventually(() => assert.equal(services.sessions.hosts.get(partial)!.status().running, false));

  const next = await restart({ stop: true });
  next.sessions.store.update(next.sessions.store.sessions.get(parent)!, { archived: undefined });
  await restart({ stop: true });
  await eventually(() => assert.equal(results(parent).length, 1));
  latest(parent).settle();
  await eventually(() => assert.equal(results(parent).length, 2));
  assert.deepEqual(results(parent).sort(), [
    '没做完：输出到上限被截断，可以回信让它接着做。',
    '没做完：输出到上限被截断，可以回信让它接着做。\n\n停下前写到：\n\n写到一半的代码',
  ].sort());
});
