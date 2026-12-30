import assert from 'node:assert/strict';
import { cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentModel } from '@polyforge/contract';
import { createClaudeAdapter } from '@polyforge/session/host';
import { claudeAccounts } from '../../../../test/fixtures/claude-accounts.mts';
import { sessionPages } from '../../src/faces/sessions.ts';
import { owner } from '../../src/services.ts';
import { agentWorld, type Live } from './agent-world.ts';

const limit = '402: You have hit your usage limit.';
const codex = { harness: 'codex' as const, model: { id: 'big' }, effort: 'high' }, codexSmall = { harness: 'codex' as const, model: { id: 'small' } }, pi = { harness: 'pi' as const, model: { provider: 'z', id: 'glm' } };
/** As Pi ends a round: two events. */
const fail = (child: Live, error = limit, more = {}) => { child.raw({ type: 'prompt_error', errorMessage: error, ...more }); child.settle(); child.raw({ type: 'prompt_done' }); };
const done = (child: Live, text: string) => { child.say(text); child.settle(); child.raw({ type: 'prompt_done' }); };
const head = (text: string) => /^\[local message id=(\S+) .* task=yes /.exec(text)?.[1];

async function world(t: TestContext, ...models: AgentModel[]) {
  const w = await agentWorld(t);
  const agent = await w.makeAgent({ name: '查错', prompt: '查。', models }), parent = await w.session();
  const born = async (at: number) => { await w.eventually(() => assert.ok(w.live.filter(l => l.id !== parent)[at]?.prompts.length)); return w.live.filter(l => l.id !== parent)[at]!; };
  const row = (id: string) => w.services.sessions.rows(owner).sessions.find(s => s.id === id)!;
  return { ...w, get services() { return w.services; }, agent, parent, born, row,
    send: (...more: string[]) => w.pf(parent, ['agent', 'start', '--agent', '查错', '--text', '看改动', ...more]),
    kids: () => w.live.filter(l => l.id !== parent) };
}

const command = (w: { services: Awaited<ReturnType<typeof agentWorld>>['services'] }, id: string, input: { type: string; message?: string }) => w.services.sessions.command(owner,
  { session: w.services.sessions.store.sessions.get(id)!, input, images: [], verify() {}, admitWrite() {} });

test('the next model gets the task as it was sent, in a new session, and answers it once', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, codexSmall, pi), out = await w.send();
  assert.equal(out.code, 0);
  const first = await w.born(0);
  first.say('看了一半。');
  fail(first);
  const next = await w.born(1);
  assert.notEqual(next.id, first.id, 'the same harness starts anew too');
  assert.deepEqual(next.requested, { model: { id: 'small' } }, 'none of the effort of the first');
  assert.equal(head(next.prompts[0]!), head(first.prompts[0]!));
  assert.ok(head(next.prompts[0]!));
  assert.match(next.prompts[0]!, /看改动\n\n前一个模型 big（Codex） 停下了：402.*完整记录：\/.*history\.jsonl/);
  assert.equal(w.row(first.id).archived, true);
  assert.equal(w.row(first.id).handedTo, next.id);
  assert.equal(w.row(next.id).startedBy, w.parent);
  assert.equal(w.row(next.id).name, w.row(first.id).name);
  done(next, '没有问题。');
  await w.eventually(() => assert.deepEqual(w.results(w.parent), ['没有问题。']));
  w.latest(w.parent).settle();
  await w.ask(w.parent, first.id, '再看测试');
  await w.eventually(() => assert.equal(next.prompts.length, 2));
  done(next, '也好。');
  await w.eventually(() => assert.deepEqual(w.results(w.parent), ['没有问题。', '也好。']));
  await w.restart();
  await delay(200);
  assert.equal(w.results(w.parent).length, 2);
});

test('an answer in the same moment goes back once and whole', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi);
  await w.send();
  const first = await w.born(0), add = w.live.push.bind(w.live);
  w.live.push = (l: Live) => {
    const push = l.prompts.push.bind(l.prompts);
    if (l.harness === 'pi') l.prompts.push = (text: string) => { queueMicrotask(() => done(l, '秒答。')); return push(text); };
    return add(l);
  };
  fail(first);
  await w.eventually(() => assert.deepEqual(w.results(w.parent), ['秒答。']));
  await delay(200);
  assert.equal(w.results(w.parent).length, 1);
});

test('a harness that does not start passes its task on', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi);
  w.broken.add('codex');
  const out = await w.send();
  assert.deepEqual([out.code, out.stderr], [0, '']);
  const next = await w.born(0);
  assert.equal(next.harness, 'pi');
  assert.match(next.prompts[0]!, /^\[local message .* task=yes [\s\S]*看改动\n\n前一个模型 big（Codex） 停下了：Could not start the session runtime\./);
  done(next, '好。');
  await w.eventually(() => assert.deepEqual(w.results(w.parent), ['好。']));
  assert.ok(!w.latest(w.parent).prompts.some(text => /Delivery failed/.test(text)));
  const inbox = await w.pf(w.parent, ['msg', 'inbox']);
  assert.doesNotMatch(inbox.stdout, /Delivery failed/);
});

test('with no model left the task goes back once with every reason', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, codexSmall, pi);
  w.broken.add('small').add('pi');
  assert.equal((await w.send()).code, 0);
  const first = await w.born(0);
  first.say('一半。');
  fail(first);
  const start = 'Could not start the session runtime.';
  await w.eventually(() => assert.deepEqual(w.results(w.parent), [`几个模型都用不了：\nbig（Codex）：${limit}\nsmall（Codex）：${start}\nglm（Pi）：${start}`]));
  await delay(300);
  assert.equal(w.results(w.parent).length, 1);
  assert.deepEqual(w.services.sessions.rows(owner).runningSessionIds, [w.parent]);
});

test('a stop, the system, the host or the task itself changes no model', { timeout: 20_000 }, async t => {
  for (const [how, back] of [
    [(c: Live, w: Awaited<ReturnType<typeof world>>) => w.services.sessions.hosts.get(c.id)!.abort(), /^被停止了/],
    [(c: Live) => fail(c, 'write failed: ENOSPC: no space left on device'), /^出错停下了：write failed/],
    [(c: Live) => fail(c, 'ACP stopReason=refusal'), /^出错停下了：ACP/], [(c: Live) => fail(c, 'Prompt is too long'), /^出错停下了：Prompt/],
    [(c: Live) => c.killed(), /^出错停下了：会话运行时被系统强制结束/],
  ] as const) {
    const w = await world(t, codex, pi);
    await w.send();
    await how(await w.born(0), w);
    await w.eventually(() => assert.equal(w.results(w.parent).length, 1));
    assert.match(w.results(w.parent)[0]!, back);
    await delay(50);
    assert.equal(w.kids().length, 1);
  }
});

test('an error the turn got over changes no model', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi);
  await w.send();
  const first = await w.born(0);
  first.raw({ type: 'prompt_error', errorMessage: 'Claude 拒绝了停止请求。' });
  done(first, '好。');
  await w.eventually(() => assert.deepEqual(w.results(w.parent), ['好。']));
  assert.equal(w.kids().length, 1);
});

test('stopped while the model changes, the session that takes over stops', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi);
  await w.send();
  const first = await w.born(0);
  fail(first);
  assert.ok(w.services.sessions.busy(first.id), 'its starter cannot be handed over now');
  assert.ok(w.services.sessions.rows(owner).runningSessionIds.includes(first.id));
  const stop = await w.pf(w.parent, ['agent', 'stop', `agent:${first.id}@localhost`]);
  assert.equal(stop.code, 0);
  await delay(300);
  assert.deepEqual(w.results(w.parent), []);
  assert.deepEqual(w.services.sessions.rows(owner).runningSessionIds, []);
  const next = w.row(first.id).handedTo!;
  assert.ok(next);
  await w.ask(w.parent, next, '接着看');
  await w.eventually(() => assert.match(w.latest(next).prompts.at(-1)!, /接着看/));
});

test('a letter sent while the model changes comes after the task', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi);
  await w.send();
  const first = await w.born(0), slow = Promise.withResolvers<void>();
  w.slow.set('pi', slow.promise);
  fail(first);
  const asked = w.ask(w.parent, first.id, '再看测试');
  await delay(100);
  assert.ok(w.services.sessions.switching(first.id));
  slow.resolve();
  await asked;
  const next = await w.born(1);
  assert.match(next.prompts[0]!, /看改动/);
  done(next, '一。');
  await w.eventually(() => assert.equal(next.prompts.length, 2));
  assert.match(next.prompts[1]!, /再看测试/);
  done(next, '二。');
  await w.eventually(() => assert.equal(w.results(w.parent).length, 1));
  w.latest(w.parent).settle();
  await w.eventually(() => assert.deepEqual(w.results(w.parent), ['一。', '二。']));
});

for (const at of ['before the task is sent on', 'after it is sent on, before the old session points to it', 'after the old session points to the new one'] as const) {
  test(`a host killed ${at} answers once`, { timeout: 20_000 }, async t => {
    const w = await world(t, codex, pi), state = join(w.root, 'state'), snap = join(w.root, 'snap');
    await w.send();
    const first = await w.born(0);
    first.say('一半。');
    const { store } = w.services.sessions, update = store.update.bind(store);
    const create = store.create.bind(store);
    store.create = (...args: Parameters<typeof create>) => { if (at.startsWith('before')) cpSync(state, snap, { recursive: true }); return create(...args); };
    store.update = (...args: Parameters<typeof update>) => {
      const points = 'handedTo' in args[1] && args[1].handedTo !== undefined;
      if (points && at.startsWith('after it')) cpSync(state, snap, { recursive: true });
      const out = update(...args);
      if (points && at.startsWith('after the old')) cpSync(state, snap, { recursive: true });
      return out;
    };
    fail(first);
    await w.born(1);
    const before = w.live.length;
    rmSync(state, { recursive: true });
    cpSync(snap, state, { recursive: true });
    await w.restart();
    await delay(300);
    for (const child of w.live.slice(before)) if (child.id !== w.parent && child.prompts.length) done(child, '做完了。');
    await delay(300);
    assert.deepEqual(w.results(w.parent), [at.startsWith('after the old') ? '做完了。' : '主机中途退出，没做完。\n\n停下前写到：\n\n一半。']);
  });
}

test('a host killed once the next model has the task goes on down the chain when that one does not start', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi, codexSmall), state = join(w.root, 'state'), snap = join(w.root, 'snap');
  await w.send();
  const first = await w.born(0), { store } = w.services.sessions, update = store.update.bind(store);
  store.update = (...args: Parameters<typeof update>) => {
    update(...args);
    if (args[1].handedTo) cpSync(state, snap, { recursive: true });
  };
  fail(first);
  await w.born(1);
  rmSync(state, { recursive: true });
  cpSync(snap, state, { recursive: true });
  w.broken.add('pi');
  await w.restart();
  await w.eventually(() => assert.equal(w.live.at(-1)!.requested?.model?.id, 'small'), 5_000);
  await w.eventually(() => assert.match(w.live.at(-1)!.prompts[0] ?? '', /看改动/));
  done(w.live.at(-1)!, '做完了。');
  await w.eventually(() => assert.deepEqual(w.results(w.parent), ['做完了。']));
});

test('a host killed once the next process is up, before the task is, goes on down the chain too', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi, codexSmall), state = join(w.root, 'state'), snap = join(w.root, 'snap');
  await w.send();
  const first = await w.born(0), { store } = w.services.sessions, update = store.update.bind(store);
  store.update = (...args: Parameters<typeof update>) => {
    update(...args);
    if (args[1].firstMessage) cpSync(state, snap, { recursive: true });
  };
  fail(first);
  await w.born(1);
  rmSync(state, { recursive: true });
  cpSync(snap, state, { recursive: true });
  w.broken.add('pi');
  await w.restart();
  await w.eventually(() => assert.equal(w.live.at(-1)!.requested?.model?.id, 'small'), 5_000);
  await w.eventually(() => assert.match(w.live.at(-1)!.prompts[0] ?? '', /看改动/));
  done(w.live.at(-1)!, '做完了。');
  await w.eventually(() => assert.deepEqual(w.results(w.parent), ['做完了。']));
});

test('a host killed while the old process stops says it is not done, however a second turn ended', { timeout: 20_000 }, async t => {
  for (const end of ['badly', 'well'] as const) {
    const w = await world(t, codex, pi), state = join(w.root, 'state'), snap = join(w.root, 'snap');
    await w.send();
    const first = await w.born(0);
    first.background('running');
    fail(first);
    first.turn();
    if (end === 'badly') fail(first, '503: overloaded'); else { first.settle(); first.raw({ type: 'prompt_done' }); }
    cpSync(state, snap, { recursive: true });
    await w.born(1);
    rmSync(state, { recursive: true });
    cpSync(snap, state, { recursive: true });
    await w.restart();
    await w.eventually(() => assert.deepEqual(w.results(w.parent), ['主机中途退出，没做完。']), 5_000);
  }
});

test('what the user asked goes along whole and once, through models that do not start and ones that fail', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, codexSmall, pi, { harness: 'claude' }), { sessionId: id } = await w.services.sessions.ensure(owner, { cwd: w.root, agent: w.agent });
  const next = async (from: string) => {
    await w.eventually(() => assert.ok(w.row(from).modelOut?.next));
    return (await command(w, from, { type: 'next_model' }) as { sessionId: string }).sessionId;
  };
  w.broken.add('codex');
  await command(w, id, { type: 'prompt', message: '改好登录' });
  await next(id).catch(() => undefined);
  await w.eventually(() => assert.equal(w.row(id).modelOut?.next?.harness, 'pi'));
  const second = await next(id);
  assert.match(w.latest(second).prompts[0]!, /主机写的。\n\n最后的要求：\n\n改好登录/);
  fail(w.latest(second));
  const third = await next(second), said = w.latest(third).prompts[0]!;
  assert.match(said, /主机写的。\n\n最后的要求：\n\n改好登录/);
  assert.equal(said.split('改好登录').length, 2 + Number(said.includes('「改好登录」')), said);
});

test('a second failure before the old process is gone changes the model once', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi, codexSmall);
  await w.send();
  const first = await w.born(0);
  first.background('running');
  fail(first);
  first.turn();
  fail(first, '503: overloaded');
  const next = await w.born(1);
  await delay(200);
  assert.deepEqual(w.kids().map(({ harness }) => harness), ['codex', 'pi']);
  done(next, '好。');
  await w.eventually(() => assert.deepEqual(w.results(w.parent), ['好。']));
});

test('a session archived while its model changes goes on nowhere, nor when its starter is', { timeout: 20_000 }, async t => {
  for (const whose of ['its own', 'its starter'] as const) {
    const w = await world(t, codex, pi);
    await w.send();
    const first = await w.born(0);
    if (whose === 'its starter') w.stuck.add(w.parent);
    fail(first);
    const archived = w.services.sessions.patch(owner, { id: whose === 'its own' ? first.id : w.parent, archived: true });
    await delay(100);
    w.latest(w.parent).exit();
    await archived;
    await w.services.sessions.settled(first.id);
    await delay(100);
    assert.deepEqual([w.kids().length, w.row(first.id).archived, w.row(first.id).handedTo], [1, true, undefined], whose);
    assert.equal(w.results(w.parent).length, whose === 'its own' ? 1 : 0);
  }
});

test('stopped by either address while the next process starts, the task is there first and only what waits is counted', { timeout: 20_000 }, async t => {
  for (const by of ['the old', 'the new'] as const) {
    const w = await world(t, codex, pi), slow = Promise.withResolvers<void>();
    await w.send();
    const first = await w.born(0);
    await w.ask(w.parent, first.id, '再看测试');
    await w.ask(w.parent, first.id, '再看文档');
    w.slow.set('pi', slow.promise);
    fail(first);
    await w.eventually(() => assert.ok(w.kids()[1]));
    const next = w.row(first.id).handedTo!, stop = w.services.stopAgent(by === 'the old' ? first.id : next);
    await delay(100);
    slow.resolve();
    assert.deepEqual([(await stop).waiting, w.kids()[1]!.prompts.length], [2, 1], by);
    assert.match(w.kids()[1]!.prompts[0]!, /看改动/);
  }
});

test('a chain that begins with the model of the host goes on, whatever the host makes its own then', { timeout: 20_000 }, async t => {
  const w = await world(t, { harness: 'codex' }, pi);
  w.defaults.codex = { requested: { model: { id: 'big' } } };
  await w.send();
  const first = await w.born(0);
  w.defaults.codex = { requested: { model: { id: 'small' } } };
  fail(first);
  assert.equal((await w.born(1)).harness, 'pi');
});

test('the next model gets what was being done, whole: a letter only while no round has ended well since', { timeout: 40_000 }, async t => {
  const long = `改好登录${'，还有这个'.repeat(400)}，完。`;
  const reports = (live: Live) => { live.background('completed'); live.turn(); done(live, '跑完了。'); };
  for (const [then, during, goesAlong] of [
    ['the letter failed', live => fail(live), true],
    ['it fails once more by itself', live => { fail(live); live.turn(); fail(live, '503: overloaded'); }, true],
    ['the letter was answered', live => { done(live, '看着呢。'); live.turn(); fail(live); }, false],
    ['its background work reported', live => { live.background('running'); done(live, '在后台跑。'); reports(live); live.turn(); fail(live); }, false],
    ['work begun before the letter reports', live => { done(live, '看过了。'); live.background('completed'); live.turn(); fail(live); }, false],
    ['the letter failed, and its background work reported', live => { live.background('running'); fail(live); reports(live); live.turn(); fail(live); }, false],
  ] as [string, (live: Live) => void, boolean][]) {
    const w = await world(t, codex, pi), { sessionId: id } = await w.services.sessions.ensure(owner, { cwd: w.root, agent: w.agent });
    await command(w, id, { type: 'prompt', message: long });
    await w.eventually(() => assert.equal(w.latest(id)?.prompts.length, 1));
    const live = w.latest(id);
    if (then.startsWith('work begun')) live.background('running');
    done(live, '改好了。');
    await w.ask(w.parent, id, '接口也看一下');
    await w.eventually(() => assert.equal(live.prompts.length, 2));
    during(live);
    await w.eventually(() => assert.ok(w.row(id).modelOut?.next));
    const { sessionId: next } = await command(w, id, { type: 'next_model' }) as { sessionId: string };
    const said = w.latest(next).prompts[0]!;
    assert.ok(said.includes(`最后的要求：\n\n${long}\n\n`), `what the user asked, whole; ${then}`);
    if (goesAlong) assert.match(said, /没做完的来信：\n\n\[local message [\s\S]*接口也看一下/, then);
    else assert.doesNotMatch(said, /没做完的来信|接口也看一下/, then);
  }
});

test('a round that ends well takes back the change that was offered', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi), { sessionId: id } = await w.services.sessions.ensure(owner, { cwd: w.root, agent: w.agent });
  await command(w, id, { type: 'prompt', message: '改好登录' });
  await w.eventually(() => assert.equal(w.latest(id)?.prompts.length, 1));
  fail(w.latest(id));
  await w.eventually(() => assert.ok(w.row(id).modelOut));
  w.latest(id).turn();
  done(w.latest(id), '跑完了。');
  assert.equal(w.row(id).modelOut, undefined);
});

test('after an update the next model gets the letter that was cut short, never one that was answered', { timeout: 20_000 }, async t => {
  for (const answered of [false, true]) {
    const w = await world(t, codex, pi), { sessionId: id } = await w.services.sessions.ensure(owner, { cwd: w.root, agent: w.agent });
    await command(w, id, { type: 'prompt', message: '改好登录' });
    await w.eventually(() => assert.equal(w.latest(id)?.prompts.length, 1));
    done(w.latest(id), '改好了。');
    await w.ask(w.parent, id, '接口也看一下');
    await w.eventually(() => assert.equal(w.latest(id).prompts.length, 2));
    if (answered) { w.latest(id).background('running'); done(w.latest(id), '看过了。'); }
    w.services.leaveGoOn();
    await w.restart({ stop: true });
    await w.eventually(() => assert.match(w.latest(id).prompts.at(-1)!, /主机刚重启过/), 5_000);
    fail(w.latest(id));
    await w.eventually(() => assert.ok(w.row(id).modelOut?.next));
    const { sessionId: next } = await command(w, id, { type: 'next_model' }) as { sessionId: string }, said = w.latest(next).prompts[0]!;
    assert.match(said, /最后的要求：\n\n改好登录/);
    assert.equal(/没做完的来信：\n\n\[local message [\s\S]*接口也看一下/.test(said), !answered, said);
  }
});

test('what goes on to a third model is what the first was at, after an update too', { timeout: 20_000 }, async t => {
  for (const asked of [true, false]) {
    const w = await world(t, codex, pi, { harness: 'claude' }), { sessionId: id } = await w.services.sessions.ensure(owner, { cwd: w.root, agent: w.agent });
    const next = async (from: string) => {
      await w.eventually(() => assert.ok(w.row(from).modelOut?.next));
      return (await command(w, from, { type: 'next_model' }) as { sessionId: string }).sessionId;
    };
    if (asked) {
      await command(w, id, { type: 'prompt', message: '改好登录' });
      await w.eventually(() => assert.equal(w.latest(id)?.prompts.length, 1));
      done(w.latest(id), '改好了。');
    }
    await w.ask(w.parent, id, '接口也看一下');
    await w.eventually(() => assert.match(w.latest(id)?.prompts.at(-1) ?? '', /接口也看一下/));
    fail(w.latest(id));
    const second = await next(id);
    w.services.leaveGoOn();
    await w.restart({ stop: true });
    await w.eventually(() => assert.match(w.latest(second).prompts.at(-1)!, /主机刚重启过/), 5_000);
    fail(w.latest(second), '503: overloaded');
    const said = w.latest(await next(second)).prompts[0]!;
    assert.match(said, asked ? /主机写的。\n\n最后的要求：\n\n改好登录\n\n没做完的来信：\n\n\[local message [\s\S]*接口也看一下/ : /主机写的。\n\n没做完的来信：\n\n\[local message [\s\S]*接口也看一下/);
    assert.equal(said.split('主人的会话发来的信。').length, 2, said);
  }
});

test('a session that took over still knows what was asked once it is done, and no longer the letter', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi, { harness: 'claude' }), { sessionId: id } = await w.services.sessions.ensure(owner, { cwd: w.root, agent: w.agent });
  await command(w, id, { type: 'prompt', message: '改好登录' });
  await w.eventually(() => assert.equal(w.latest(id)?.prompts.length, 1));
  done(w.latest(id), '改好了。');
  await w.ask(w.parent, id, '接口也看一下');
  await w.eventually(() => assert.equal(w.latest(id).prompts.length, 2));
  fail(w.latest(id));
  await w.eventually(() => assert.ok(w.row(id).modelOut?.next));
  const { sessionId: second } = await command(w, id, { type: 'next_model' }) as { sessionId: string };
  done(w.latest(second), '都看过了。');
  w.latest(second).turn();
  fail(w.latest(second));
  await w.eventually(() => assert.ok(w.row(second).modelOut?.next));
  const { sessionId: third } = await command(w, second, { type: 'next_model' }) as { sessionId: string };
  assert.match(w.latest(third).prompts[0]!, /主机写的。\n\n最后的要求：\n\n改好登录\n\n最后说到：\n\n都看过了。/);
});

test('after a handover too the next model gets what the user asked, not how to write the note', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi), { sessionId: id } = await w.services.sessions.ensure(owner, { cwd: w.root, agent: w.agent });
  await command(w, id, { type: 'prompt', message: '改好登录' });
  await w.eventually(() => assert.equal(w.latest(id)?.prompts.length, 1));
  done(w.latest(id), '改好了。');
  await command(w, id, { type: 'handover' });
  await w.eventually(() => assert.equal(w.latest(id).prompts.length, 2));
  done(w.latest(id), '登录改好了，等用户说话。');
  await w.eventually(() => assert.ok(w.row(id).handedTo));
  const second = w.row(id).handedTo!;
  done(w.latest(second), '接上了。');
  w.latest(second).turn();
  fail(w.latest(second));
  await w.eventually(() => assert.ok(w.row(second).modelOut?.next));
  const { sessionId: third } = await command(w, second, { type: 'next_model' }) as { sessionId: string };
  assert.match(w.latest(third).prompts[0]!, /主机写的。\n\n最后的要求：\n\n改好登录\n\n最后说到：\n\n接上了。/);
});

test('a host killed before the first process is up gives the task to the next model when the first does not start', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi), state = join(w.root, 'state'), snap = join(w.root, 'snap'), up = Promise.withResolvers<void>();
  w.slow.set('codex', up.promise);
  const sent = w.send();
  await w.eventually(() => assert.equal(w.kids().length, 1));
  cpSync(state, snap, { recursive: true });
  up.resolve();
  await sent;
  rmSync(state, { recursive: true });
  cpSync(snap, state, { recursive: true });
  w.broken.add('codex');
  await w.restart();
  await w.eventually(() => assert.match(w.live.at(-1)!.prompts[0] ?? '', /看改动\n\n前一个模型 big/), 5_000);
  assert.equal(w.live.at(-1)!.harness, 'pi');
  done(w.live.at(-1)!, '做完了。');
  await w.eventually(() => assert.deepEqual(w.results(w.parent), ['做完了。']));
});

test('a host killed once the first task named the session, before the process had it, goes on down the chain too', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi), state = join(w.root, 'state'), snap = join(w.root, 'snap');
  const { store } = w.services.sessions, update = store.update.bind(store);
  store.update = (...args: Parameters<typeof update>) => {
    update(...args);
    if (args[1].firstMessage && args[0].startedBy) cpSync(state, snap, { recursive: true });
  };
  await w.send();
  await w.born(0);
  rmSync(state, { recursive: true });
  cpSync(snap, state, { recursive: true });
  w.broken.add('codex');
  await w.restart();
  await w.eventually(() => assert.match(w.live.at(-1)!.prompts[0] ?? '', /看改动\n\n前一个模型 big/), 5_000);
  done(w.live.at(-1)!, '做完了。');
  await w.eventually(() => assert.deepEqual(w.results(w.parent), ['做完了。']));
});

test('after a restart a question to a session whose first task went back changes no model', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi);
  await w.send('--harness', 'pi');
  fail(await w.born(0), limit, { resetsAt: Date.now() + 3_600_000 });
  await w.eventually(() => assert.equal(w.results(w.parent).length, 1));
  w.latest(w.parent).settle();
  w.broken.add('codex');
  const { stdout } = await w.send(), id = /agent:([0-9a-f-]+)@localhost/.exec(stdout)![1]!;
  await w.eventually(() => assert.match(w.results(w.parent)[1] ?? '', /^几个模型都用不了：\nbig[^\n]*\nglm（Pi）：额度用完了/));
  w.latest(w.parent).settle();
  await w.restart();
  await w.services.sessions.resume(owner, { id: w.parent });
  await w.ask(w.parent, id, '再看测试');
  await delay(300);
  assert.equal(w.services.mailbox.lettersIn(`session:${id}`).at(-1)!.status, 'failed');
  assert.equal(w.kids().length, 1);
  assert.deepEqual([w.row(id).archived, w.row(id).handedTo], [false, undefined]);
});

test('a model that fails at once after background work failed passes on what the user asked, once and as no letter', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi, { harness: 'claude' }), { sessionId: id } = await w.services.sessions.ensure(owner, { cwd: w.root, agent: w.agent });
  const next = async (from: string) => {
    await w.eventually(() => assert.ok(w.row(from).modelOut?.next));
    return (await command(w, from, { type: 'next_model' }) as { sessionId: string }).sessionId;
  };
  await command(w, id, { type: 'prompt', message: '改好登录' });
  await w.eventually(() => assert.equal(w.latest(id)?.prompts.length, 1));
  done(w.latest(id), '在后台跑。');
  w.latest(id).turn();
  fail(w.latest(id));
  const second = await next(id);
  fail(w.latest(second), '503: overloaded');
  const said = w.latest(await next(second)).prompts[0]!;
  assert.match(said, /主机写的。\n\n最后的要求：\n\n改好登录\n\n/);
  assert.equal(said.split('最后的要求：').length, 2, said);
  assert.doesNotMatch(said, /没做完的来信/);
});

test('a model out of its allowance is passed over until the date it gave', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, codexSmall, pi);
  await w.send();
  fail(await w.born(0), 'API Error: Request rejected (429)', { resetsAt: Date.now() + 3_600_000 });
  const next = await w.born(1);
  done(next, '好。');
  await w.eventually(() => assert.equal(w.results(w.parent).length, 1));
  w.latest(w.parent).settle();
  w.broken.add('small').add('pi');
  await w.send();
  await w.eventually(() => assert.equal(w.results(w.parent).length, 2));
  assert.match(w.results(w.parent)[1]!, /^几个模型都用不了：\nbig（Codex）：额度用完了，约 60 分钟后恢复\nsmall（Codex）：Could not.*\nglm（Pi）：Could not/);
});

test('--harness names where to begin; a model outside the chain is never changed', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, codexSmall, pi);
  await w.send('--harness', 'pi');
  assert.equal((await w.born(0)).harness, 'pi');
  await w.send('--harness', 'codex', '--model', 'other');
  const other = await w.born(1);
  assert.equal(other.requested?.model?.id, 'other');
  fail(other);
  await w.eventually(() => assert.deepEqual(w.results(w.parent), [`出错停下了：${limit}`]));
  assert.equal(w.kids().length, 2);
});

test('a session the user talks in waits for one press', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, codexSmall, pi), { sessionId: id } = await w.services.sessions.ensure(owner, { cwd: w.root, agent: w.agent });
  const press = () => command(w, id, { type: 'next_model' }) as Promise<{ sessionId: string }>;
  await command(w, id, { type: 'prompt', message: '改好登录' });
  await w.eventually(() => assert.equal(w.latest(id)?.prompts.length, 1));
  const first = w.latest(id);
  first.say('一半。');
  fail(first);
  await w.eventually(() => assert.deepEqual(w.row(id).modelOut, { tried: [{ model: 'big（Codex）', why: limit }], next: { harness: 'codex', model: { id: 'small' } } }));
  await delay(100);
  assert.equal(w.kids().length, 1);
  assert.equal((await press()).sessionId, id);
  const second = w.latest(id);
  assert.notEqual(second, first);
  assert.deepEqual(second.requested, { model: { id: 'small' } });
  assert.match(second.prompts[0]!, /最后的要求：\n\n改好登录/);
  assert.equal(w.row(id).modelOut, undefined);
  fail(second, '503: overloaded');
  await w.eventually(() => assert.equal(w.row(id).modelOut?.next?.harness, 'pi'));
  w.broken.add('pi');
  await assert.rejects(press());
  assert.equal(w.row(id).archived, false);
  assert.equal(w.row(id).modelOut?.next, undefined);
  assert.equal(w.row(id).modelOut?.tried.length, 3);
});

test('another harness takes over from a session the user talks in', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi), { sessionId: id } = await w.services.sessions.ensure(owner, { cwd: w.root, agent: w.agent });
  await command(w, id, { type: 'prompt', message: '改好登录' });
  await w.eventually(() => assert.equal(w.latest(id)?.prompts.length, 1));
  w.latest(id).say('一半。');
  fail(w.latest(id));
  await w.eventually(() => assert.ok(w.row(id).modelOut?.next));
  const child = await w.start(id, '--harness', 'claude', '--text', '查');
  await w.eventually(() => assert.equal(w.latest(child)?.prompts.length, 1));
  await assert.rejects(command(w, id, { type: 'next_model' }), { httpStatus: 409, detail: '派出去的「查」还没做完，等它交回结论再交接。' });
  assert.deepEqual([w.row(id).archived, w.row(id).modelOut?.next?.harness], [false, 'pi']);
  await w.services.stopAgent(child);
  const { sessionId: next } = await command(w, id, { type: 'next_model' }) as { sessionId: string };
  assert.equal(w.row(id).handedTo, next);
  assert.match(w.latest(next).prompts[0]!, /最后的要求：\n\n改好登录\n\n最后说到：\n\n一半。/);
});

test('a first word its model never took goes to the next one whole', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi), { sessionId: id } = await w.services.sessions.ensure(owner, { cwd: w.root, agent: w.agent });
  w.broken.add('codex');
  await command(w, id, { type: 'prompt', message: '改好登录' });
  await w.eventually(() => assert.ok(w.row(id).modelOut?.next));
  const { sessionId: next } = await command(w, id, { type: 'next_model' }) as { sessionId: string };
  assert.match(w.latest(next).prompts[0]!, /最后的要求：\n\n改好登录/);
});

test('each change goes on down the chain, whatever the host makes its own model', { timeout: 20_000 }, async t => {
  const follow = { harness: 'codex' as const }, w = await world(t, follow, codex, pi);
  w.defaults.codex = { requested: { model: { id: 'big' } } };
  await w.send();
  const first = await w.born(0);
  assert.equal(first.requested?.model?.id, 'big');
  fail(first);
  const next = await w.born(1);
  assert.equal(next.harness, 'pi', 'the host model and the backup are one');
  done(next, '好。');
  await w.eventually(() => assert.equal(w.results(w.parent).length, 1));
  await w.services.sessions.agents.change(owner, { action: 'change', id: w.agent, change: { picks: { models: [codex, follow, pi] } } });
  w.defaults.codex = { requested: { model: { id: 'small' } } };
  await w.send();
  fail(await w.born(2));
  const third = await w.born(3);
  assert.equal(third.requested?.model?.id, 'small');
  w.defaults.codex = { requested: { model: { id: 'big' } } };
  fail(third);
  assert.equal((await w.born(4)).harness, 'pi');
});

test('a turn no task opened asks the user, with the words the user last said', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi), { sessionId: id } = await w.services.sessions.ensure(owner, { cwd: w.root, agent: w.agent });
  await command(w, id, { type: 'prompt', message: '改好登录' });
  await w.eventually(() => assert.equal(w.latest(id)?.prompts.length, 1));
  const live = w.latest(id);
  done(live, '改好了。');
  w.services.mailbox.accept({ id: 'go-on:1', from: 'user:owner@localhost', to: `session:${id}`, text: '主机更新好了，接着做。', at: new Date().toISOString(), source: 'system' });
  await w.eventually(() => assert.equal(live.prompts.length, 2));
  fail(live);
  await w.eventually(() => assert.equal(w.row(id).modelOut?.next?.harness, 'pi'));
  live.turn();
  fail(live, '503: overloaded');
  await w.eventually(() => assert.equal(w.row(id).modelOut?.tried[0]?.why, '503: overloaded'));
  await delay(100);
  assert.equal(w.kids().length, 1);
  assert.equal(w.row(id).archived, false);
  const { sessionId: next } = await command(w, id, { type: 'next_model' }) as { sessionId: string };
  assert.match(w.latest(next).prompts[0]!, /最后的要求：\n\n改好登录\n\n最后说到/);
});

test('the last model out stops its background work and answers before it takes the next letter', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi);
  await w.send('--harness', 'pi');
  const only = await w.born(0);
  only.background('running');
  only.say('测试在后台跑。');
  await w.ask(w.parent, only.id, '再看测试');
  fail(only);
  await w.eventually(() => assert.equal(w.results(w.parent).length, 1));
  assert.match(w.results(w.parent)[0]!, /^几个模型都用不了：\nglm（Pi）：402[\s\S]*停下前写到：\n\n测试在后台跑。$/);
  assert.equal(w.services.sessions.hosts.get(only.id)!.backgroundTasks().length, 0);
  await w.eventually(() => assert.match(w.latest(only.id).prompts.at(-1)!, /再看测试/));
  done(w.latest(only.id), '二。');
  w.latest(w.parent).settle();
  await w.eventually(() => assert.equal(w.results(w.parent)[1], '二。'));
  assert.equal(w.results(w.parent).length, 2);
});

test('a process that does not stop keeps the next model from starting, and the task goes back with why', { timeout: 30_000 }, async t => {
  const w = await world(t, codex, pi);
  await w.send();
  const first = await w.born(0);
  w.stuck.add(first.id);
  fail(first);
  await w.eventually(() => assert.equal(w.results(w.parent).length, 1), 15_000);
  assert.equal(w.results(w.parent)[0], `big（Codex）：${limit}\n没有换模型：会话没能在 10 秒内停止。`);
  assert.equal(w.kids().length, 1);
  assert.equal(w.row(first.id).archived, false);
});

test('what the user says in a started session fails as before: no card, and it stays with its starter', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi);
  await w.send();
  const first = await w.born(0);
  done(first, '好。');
  await w.eventually(() => assert.equal(w.results(w.parent).length, 1));
  await command(w, first.id, { type: 'prompt', message: '你看了哪些？' });
  await w.eventually(() => assert.equal(first.prompts.length, 2));
  fail(first);
  await delay(100);
  assert.equal(w.row(first.id).modelOut, undefined);
  assert.equal(w.kids().length, 1);
  assert.equal(w.row(first.id).startedBy, w.parent);
  assert.equal((await w.pf(w.parent, ['agent', 'stop', `agent:${first.id}@localhost`])).code, 0);
});

test('a model named outside the chain is used even while the first one rests', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi);
  await w.send();
  fail(await w.born(0), limit, { resetsAt: Date.now() + 3_600_000 });
  await w.born(1);
  await w.send('--model', 'other');
  const named = await w.born(2);
  assert.deepEqual([named.harness, named.requested?.model?.id], ['codex', 'other']);
  await w.send('--model', 'big');
  assert.equal((await w.born(3)).harness, 'pi', 'one of the chain begins there and passes over what rests');
});

test('the page sees a changing session as running, so its stop reaches the session that takes over', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi), { sessions } = w.services;
  const { agent } = sessionPages({ sessions, readHost: (s: { id: string }) => sessions.hosts.get(s.id) } as never);
  const status = async (id: string) => {
    let body = '';
    await agent({ params: { id }, operation: { path: '/api/agent/{id}/lease' }, req: { headers: {} }, verify() {},
      res: { writeHead() { return this; }, setHeader() {}, end(text: string) { body = text; } } } as never);
    return JSON.parse(body) as { running: boolean };
  };
  await w.send();
  const first = await w.born(0);
  fail(first);
  assert.equal((await status(first.id)).running, true);
  await command(w, first.id, { type: 'abort' });
  await w.eventually(() => assert.match(w.results(w.parent)[0] ?? '', /^被停止了，没做完。/));
  assert.equal(w.results(w.parent).length, 1);
  assert.equal((await status(first.id)).running, false);
  assert.deepEqual(sessions.rows(owner).runningSessionIds, [w.parent]);
});

test('stopped while the model changes, what still waits is kept and counted where the task went', { timeout: 20_000 }, async t => {
  const w = await world(t, codex, pi);
  await w.send();
  const first = await w.born(0);
  await w.ask(w.parent, first.id, '再看测试');
  await w.ask(w.parent, first.id, '再看文档');
  fail(first);
  const stopped = await w.services.stopAgent(first.id), next = w.row(first.id).handedTo!;
  assert.equal(stopped.waiting, 2);
  await w.services.reconcile();
  await delay(1_500);
  assert.deepEqual(w.kids().filter(l => l.id === next).flatMap(l => l.prompts).length, 1, 'only the task it was stopped at');
  assert.deepEqual(w.services.sessions.rows(owner).runningSessionIds, []);
  await w.ask(w.parent, first.id, '接着做');
  for (const word of ['再看测试', '再看文档', '接着做']) {
    await w.eventually(() => assert.ok(w.latest(next).prompts.at(-1)!.includes(word)));
    done(w.latest(next), `${word}好了。`);
  }
  const all = w.kids().flatMap(l => l.prompts);
  for (const word of ['再看测试', '再看文档', '接着做']) assert.equal(all.filter(text => text.split('\n')[2] === word).length, 1);
  assert.equal(w.kids().filter(l => l.id === first.id).flatMap(l => l.prompts).length, 1, 'none went to the old session');
});

test('no account changes with the model', { timeout: 40_000 }, async t => {
  const h = claudeAccounts(t);
  await h.add('B');
  await h.use('default');
  h.limit('login of default', Math.ceil(Date.now() / 1000) * 1000 + 3_600_000);
  const claude = createClaudeAdapter(() => h.binary, h.state), used = claude.account!();
  const w = await agentWorld(t, { claude }), parent = await w.session('codex');
  await w.makeAgent({ name: '查错', prompt: '查。', models: [{ harness: 'claude', model: { id: 'opus' } }, { harness: 'claude', model: { id: 'sonnet' } }, pi] });
  await w.start(parent, '--agent', '查错', '--text', '看改动');
  await w.eventually(() => assert.equal(w.live.at(-1)?.prompts.length, 1), 20_000);
  assert.equal(w.live.at(-1)!.harness, 'pi');
  assert.match(w.live.at(-1)!.prompts[0]!, /opus（Claude Code） 停下了：额度用完了[\s\S]*sonnet（Claude Code） 停下了：额度用完了/);
  assert.deepEqual(h.prompts().map(([, signIn]) => signIn), ['login of default', 'login of default']);
  assert.deepEqual(claude.account!(), used);
});
