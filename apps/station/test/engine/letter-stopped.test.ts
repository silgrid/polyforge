// carries: packages/messaging/src/progress.ts packages/messaging/src/hand-back.ts apps/station/src/services.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { owner } from '../../src/services.ts';
import { letterWorld } from './letter-world.ts';

const timeout = 60_000, afterBackground = 2_300;

test('a letter left unanswered is told once', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关'), letter = await w.write(a, b, '登录页断网时会一直转圈\n第二行'), session = w.latest(b);
  session.say('看完了。\n\n/login 的超时改好了，整套测试过了。');
  session.settle();
  await w.eventually(() => assert.equal(w.latest(a).prompts.length, 1));
  const [notice] = w.latest(a).prompts;
  assert.ok(notice!.includes(`你写的信「登录页断网时会一直转圈」对方没有回：它做完了这一轮，没有写回信。
它最后说：「/login 的超时改好了，整套测试过了。」
只通知这一次，不用回这条通知。先告诉主人；主人要接着问，再用 pf msg reply ${letter} --text "…"。`), notice);
  assert.ok(!notice!.includes('Reply with id'), 'it is not a letter to answer');
  assert.equal((await w.standing(a, letter)).answer, 'stopped');
  w.latest(a).say('知道了。');
  w.latest(a).settle();
  await w.services.sessions.deliver(owner, { id: b, text: '可以改' });
  session.settle();
  await delay(100);
  assert.deepEqual([w.notices(a).length, w.notices(b).length], [1, 0]);

  const asked = await w.write(a, b, '再看注册');
  assert.equal((await w.pf(b, ['msg', 'reply', asked, '--text', '好了'])).code, 0);
  session.settle();
  await w.eventually(() => assert.ok(w.latest(a).prompts.at(-1)!.includes('好了')));
  w.latest(a).settle();
  assert.equal((await w.standing(a, asked)).answer, 'answered');
  await w.write(a, b, '再看退出');
  await w.ask(b, a, '退出也好了');
  session.settle();
  await delay(100);
  assert.deepEqual([w.notices(a).length, w.notices(b).length], [1, 0], 'an answer counts, by reply or as a letter of its own');
});

test('an answer to another letter of the writer counts, and a matter marked done tells nothing', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关'), first = await w.write(a, b, '一');
  await w.pf(b, ['msg', 'reply', first, '--text', '好了']);
  w.latest(b).settle();
  await w.write(a, b, '二');
  await w.pf(b, ['msg', 'reply', first, '--text', '两件都好了']);
  w.latest(b).settle();
  const third = await w.write(a, b, '三');
  assert.equal((await w.pf(a, ['msg', 'done', third])).code, 0);
  w.latest(b).settle();
  await delay(100);
  assert.deepEqual(w.notices(a), []);
});

test('a turn that failed says why', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关');
  await w.write(a, b, '一');
  w.latest(b).raw({ type: 'prompt_error', errorMessage: '余额不足' });
  w.latest(b).settle();
  await w.eventually(() => assert.equal(w.notices(a).length, 1));
  assert.match(w.notices(a)[0]!, /对方没有回：出错停下了：余额不足\n/);
});

test('a turn that was stopped says so', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关');
  await w.write(a, b, '一');
  w.latest(b).say('做一半。');
  await w.services.sessions.hosts.get(b)!.abort();
  await w.eventually(() => assert.equal(w.notices(a).length, 1));
  assert.match(w.notices(a)[0]!, /对方没有回：被停止了，没做完。\n它最后说：「做一半。」/);
});

test('a host that died says so once', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关'), letter = await w.write(a, b, '一');
  w.latest(b).say('做一半。');
  await w.restart();
  await w.eventually(() => assert.equal(w.notices(a).length, 1));
  assert.match(w.notices(a)[0]!, /对方没有回：对方主机中途退出，没做完。\n它最后说：「做一半。」/);
  await w.services.catchUp();
  await w.restart({ ready: ({ progress }) => assert.equal(progress.standing(letter, `session:${b}`).answer, 'stopped') });
  await delay(100);
  assert.equal(w.notices(a).length, 1);
});

test('a host that died with another letter waiting', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关'), c = await w.session('claude', '第三个');
  await w.write(a, b, '一');
  await w.ask(c, b, '二');
  await w.restart();
  await w.eventually(() => assert.match(w.latest(b).prompts.at(-1)!, /二/));
  await w.eventually(() => assert.equal(w.notices(a).length, 1));
  assert.match(w.notices(a)[0]!, /中途退出/);
  assert.deepEqual(w.notices(c), []);
});

test('another letter ends the one before it', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关'), c = await w.session('claude', '第三个');
  await w.write(a, b, '一');
  const session = w.latest(b);
  session.background('running');
  session.say('后台跑着。');
  session.settle();
  await w.write(c, b, '二');
  await w.eventually(() => assert.equal(w.notices(a).length, 1));
  assert.match(w.notices(a)[0]!, /对方没有回：它转去做别的事了，没有写回信。\n它最后说：「后台跑着。」/);
  session.background('completed');
  session.settle();
  await delay(afterBackground);
  assert.deepEqual([w.notices(a).length, w.notices(c).length], [1, 1]);
  w.latest(a).settle();
  w.latest(c).settle();

  await w.write(a, b, '三');
  session.background('running');
  session.settle();
  await w.write(a, b, '四');
  assert.equal(w.notices(a).length, 1, 'the next letter of the same writer takes its place');
  session.background('completed');
  session.settle();
  await delay(afterBackground);
  assert.equal(w.notices(a).length, 2);
  assert.match(w.notices(a)[1]!, /你写的信「四」/);
});

test('work that ended inside the turn waits', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关');
  await w.write(a, b, '一');
  const session = w.latest(b);
  session.background('running');
  session.say('后台跑着。');
  session.settle();
  await delay(50);
  assert.deepEqual(w.notices(a), [], 'nor while it runs');
  session.turn();
  session.background('completed');
  session.settle();
  await delay(100);
  assert.deepEqual(w.notices(a), []);
  session.turn();
  session.say('后台的结果。');
  await delay(afterBackground);
  assert.deepEqual(w.notices(a), []);
  session.settle();
  await w.eventually(() => assert.equal(w.notices(a).length, 1));
  assert.match(w.notices(a)[0]!, /它最后说：「后台的结果。」/);
});

test('a planned update tells nothing', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关'), letter = await w.write(a, b, '一');
  w.services.leaveGoOn();
  await w.restart({ stop: true });
  await w.eventually(() => assert.match(w.latest(b).prompts.at(-1)!, /重启过/));
  await delay(100);
  assert.deepEqual(w.notices(a), []);
  assert.equal(w.services.progress.standing(letter, `session:${b}`).progress?.state, 'working');
  w.latest(b).say('接着做完了。');
  w.latest(b).settle();
  await w.eventually(() => assert.equal(w.notices(a).length, 1));
  assert.match(w.notices(a)[0]!, /它做完了这一轮，没有写回信。\n它最后说：「接着做完了。」/);
});

test('a ticket butler tells nothing', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关');
  w.services.sessions.store.sessions.get(b)!.butler = { cell: 'demo', project: 'demo', wi: 'wi_1', generation: 1 };
  w.services.hubs.set('demo', { root: w.root, machine: 'm', guard: { list: () => [], view: () => undefined }, projectOf: () => undefined,
    projects: { rowFor: () => ({ view: () => ({ sessionId: b }) }) } } as never);
  const { mailbox } = w.services, { id } = await mailbox.local({ kind: 'agent', address: `session:${a}` }).send({ to: `agent:${b}@localhost`, text: '票怎么样了' });
  await w.eventually(() => assert.equal(w.latest(b).prompts.length, 1));
  assert.equal((await w.standing(a, id)).progress.state, 'working');
  w.latest(b).settle();
  await delay(100);
  const { answer, progress } = await w.standing(a, id);
  assert.deepEqual([w.notices(a), answer, progress], [[], undefined, undefined]);
});

test('a started task tells nothing', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), id = await w.start(a, '--harness', 'claude', '--text', '看改动');
  w.latest(id).say('没有问题。');
  w.latest(id).settle();
  await w.eventually(() => assert.deepEqual(w.results(a), ['没有问题。']));
  await delay(100);
  assert.deepEqual(w.notices(a), []);
});

test('a started session its starter stops says so to another writer, right after its background work ended too', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), c = await w.session('claude', '第三个'), id = await w.start(a, '--harness', 'claude', '--text', '看改动');
  w.latest(id).settle();
  await w.write(c, id, '顺便看注册');
  w.latest(id).background('running');
  w.latest(id).settle();
  w.latest(id).background('completed');
  assert.equal((await w.pf(a, ['agent', 'stop', id])).code, 0);
  assert.deepEqual(w.notices(c).map(text => /对方没有回：(.*)/.exec(text)![1]), ['被停止了，没做完。']);
});
