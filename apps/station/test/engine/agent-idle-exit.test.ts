// carries: packages/session/src/service/turns.ts packages/session/src/service/pages.ts apps/station/src/services.ts
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { presets } from '@polyforge/session/host';
import { owner } from '../../src/services.ts';
import { switchWorld } from './switch-world.ts';

const after = 400, T = { timeout: 60_000 };

async function world(t: TestContext) {
  const w = await switchWorld(t, { idleExit: { after, every: 20 } }), parent = await w.session();
  const runtime = (id: string) => w.services.sessions.hosts.get(id)!.debug().runtime;
  const texts = (id: string) => w.live.filter(row => row.id === id).flatMap(({ prompts }) => prompts);
  async function atRest(...args: string[]) {
    const id = await w.start(parent, ...(args.length ? args : ['--harness', 'codex']), '--text', '看改动');
    w.latest(id).say('没有问题。');
    w.latest(id).settle();
    return id;
  }
  async function leaving() {
    const id = await atRest();
    w.stuck.add(id);
    return id;
  }
  const gone = (id: string) => w.eventually(() => assert.equal(runtime(id), 'none'));
  return { ...w, parent, runtime, texts, atRest, leaving, gone, folder: w.gone };
}

test('a started session at rest gives up its process and stays; the next letter goes on in it, each answer handed back once', T, async t => {
  const w = await world(t), { parent, row, ask, latest, results, eventually } = w;
  await w.makeAgent({ name: '只看', prompt: '只看不改', models: [{ harness: 'claude', model: { id: 'opus' }, effort: 'high' }], access: 'look' });
  const id = await w.atRest('--agent', '只看'), first = latest(id);
  await eventually(() => assert.deepEqual(results(parent), ['没有问题。']));
  await w.gone(id);
  latest(parent).settle();
  assert.equal(row(id).archived, undefined);
  assert.equal(row(id).inFlight, false);
  await ask(parent, id, '再看测试');
  await eventually(() => assert.match(latest(id).prompts.at(-1) ?? '', /再看测试/));
  assert.notEqual(latest(id), first);
  assert.deepEqual([latest(id).requested, latest(id).access], [{ model: { id: 'opus' }, effort: 'high' }, presets.look]);
  latest(id).say('测试没问题。');
  latest(id).settle();
  await eventually(() => assert.deepEqual(results(parent), ['没有问题。', '测试没问题。']));
  await w.gone(id);
  assert.deepEqual(results(parent), ['没有问题。', '测试没问题。']);
  assert.equal(w.store().history(id, 50).messages.filter(message => message && 'role' in message && message.role === 'assistant').length, 2);
});

test('the wait begins anew with the last thing that ended', T, async t => {
  const w = await world(t), id = await w.atRest();
  for (let round = 0; round < 3; round++) {
    await delay(after / 2);
    w.latest(id).background('running');
    w.latest(id).background('completed');
  }
  const ended = Date.now();
  assert.equal(w.runtime(id), 'ready');
  await w.gone(id);
  assert.ok(Date.now() - ended >= after - 20, `${Date.now() - ended}`);
});

test('a session at work keeps its process, whatever it is at, and gives it up after that', T, async t => {
  const w = await world(t);
  const timer = (status: string) => ({ type: 'background_task', taskId: 'c1', kind: 'cron', status, label: '每天看一次' });
  const { promise, resolve } = Promise.withResolvers<void>();
  const work: Record<string, [(id: string) => unknown, (id: string) => unknown]> = {
    turn: [id => w.latest(id).turn(), id => w.latest(id).settle()],
    background: [id => w.latest(id).background('running'), id => w.latest(id).background('completed')],
    timer: [id => w.latest(id).raw(timer('running')), id => w.latest(id).raw(timer('completed'))],
    question: [id => w.latest(id).raw({ type: 'extension_ui_request', id: 'q', method: 'confirm', title: '删掉吗', message: 'rm' }), id => w.latest(id).raw({ type: 'extension_ui_closed', id: 'q' })],
    'unseen work': [id => { w.latest(id).busy = true; }, id => { w.latest(id).busy = false; }],
    change: [id => w.services.sessions.hosts.get(id)!.fork(() => promise), () => resolve()],
    letter: [async id => { await w.services.mailbox.hold(id); void w.ask(w.parent, id, '等着'); }, id => w.services.mailbox.resume(id)],
  };
  const ids = new Map<string, string>();
  for (const [name, [begin]] of Object.entries(work)) {
    const id = await w.atRest();
    ids.set(name, id);
    void begin(id);
  }
  await delay(after * 3);
  for (const [name, id] of ids) assert.equal(w.runtime(id), 'ready', name);
  for (const [name, [, end]] of Object.entries(work)) await end(ids.get(name)!);
  await w.eventually(() => assert.match(w.latest(ids.get('letter')!).prompts.at(-1)!, /等着/));
  w.latest(ids.get('letter')!).settle();
  for (const [name, id] of ids) await w.eventually(() => assert.equal(w.runtime(id), 'none', name));
});

test("a user's own session, one on duty among them, keeps its process", T, async t => {
  const w = await world(t), { sessions } = w.services;
  const agent = await w.makeAgent({ name: '值守', prompt: '看家', models: [{ harness: 'claude' }] });
  await sessions.agents.change(owner, { action: 'change', id: agent, change: { onDuty: true } });
  const { sessionId } = await sessions.ensure(owner, { agent, cwd: w.root }) as { sessionId: string };
  assert.equal(w.listed().find(row => row.id === sessionId)?.onDuty, true);
  await w.round(sessionId, '看', '好');
  await w.round(w.parent, '看', '好');
  await delay(after * 3);
  for (const id of [sessionId, w.parent]) assert.equal(w.runtime(id), 'ready');
});

test('what comes while the process is on its way out is taken once it is gone, once each', T, async t => {
  const w = await world(t), { ask, latest, results, texts, eventually } = w;
  const [byLetter, byUser] = [await w.leaving(), await w.leaving()];
  await eventually(() => { for (const id of [byLetter, byUser]) assert.equal(w.runtime(id), 'retiring'); });
  const handed = results(w.parent).length;
  void ask(w.parent, byLetter, '再看测试');
  const said = w.send(byUser, '你看了哪些文件？', undefined, {}, 'r1');
  await delay(100);
  for (const id of [byLetter, byUser]) {
    assert.equal(texts(id).length, 1);
    w.stuck.delete(id);
    latest(id).exit();
  }
  assert.equal((await said).status, 200);
  await eventually(() => assert.match(texts(byLetter).at(-1)!, /再看测试/));
  assert.deepEqual([texts(byLetter).length, texts(byUser).length], [2, 2]);
  latest(byUser).say('三个。');
  latest(byUser).settle();
  await w.gone(byUser);
  assert.equal(results(w.parent).length, handed);
});

test('what the user says while the process is on its way out does not start a session archived meanwhile, or one whose workspace is gone', T, async t => {
  const w = await world(t), [archived, removed] = [await w.leaving(), await w.leaving()];
  await w.eventually(() => { for (const id of [archived, removed]) assert.equal(w.runtime(id), 'retiring'); });
  const leave = (id: string) => { w.stuck.delete(id); w.latest(id).exit(); };
  const first = w.send(archived, '你看了哪些文件？', undefined, {}, 'r1');
  const archiving = w.page('PATCH', '/api/sessions/{id}', { id: archived, body: { archived: true } });
  await w.eventually(() => assert.equal(w.row(archived).archived, true));
  leave(archived);
  assert.deepEqual([(await archiving).status, (await first).status, w.runtime(archived), w.texts(archived).length], [200, 409, 'none', 1]);
  const second = w.send(removed, '你看了哪些文件？', undefined, {}, 'r2');
  await delay(50);
  w.folder.at = new Date().toISOString();
  leave(removed);
  assert.deepEqual([(await second).status, w.runtime(removed), w.texts(removed).length], [409, 'none', 1]);
});

test('a change of permissions while the process is on its way out waits for it and is taken', T, async t => {
  const w = await world(t), id = await w.leaving();
  await w.eventually(() => assert.equal(w.runtime(id), 'retiring'));
  const changed = w.page('POST', '/api/sessions/{id}/permissions', { id, body: { access: presets.look } });
  await delay(50);
  w.stuck.delete(id);
  w.latest(id).exit();
  const { status, value } = await changed;
  assert.equal(status, 200, JSON.stringify(value));
  assert.deepEqual(w.row(id).access, presets.look);
});

test('a mailbox that cannot be read keeps the process, says so once a check, and is asked for the one session', T, async t => {
  const w = await world(t), said: string[] = [], { write } = process.stderr;
  await w.pf(w.parent, ['msg', 'send', '--to', `agent:${await w.session('pi', '别的会话')}@localhost`, '--text', '在吗']);
  const asked: string[] = [], { mailbox } = w.services, { awaits } = mailbox;
  let broken = true;
  mailbox.awaits = address => { asked.push(address); if (broken) throw new Error('EMFILE: too many open files'); return awaits(address); };
  process.stderr.write = ((text: string) => { said.push(text); return true; }) as typeof write;
  t.after(() => { process.stderr.write = write; });
  const id = await w.atRest();
  await delay(after * 3);
  assert.equal(w.runtime(id), 'ready');
  assert.ok(said.some(line => line.includes('EMFILE')));
  broken = false;
  await w.gone(id);
  assert.deepEqual([...new Set(asked)], [`session:${id}`]);
});

test('the answer to a letter it sent wakes a session whose process is gone', T, async t => {
  const w = await world(t), other = await w.session('pi', '别的会话'), id = await w.atRest();
  await w.ask(id, other, '接口定了吗');
  const letter = /^\[local message id=(\S+)/.exec(w.latest(other).prompts.at(-1)!)![1]!;
  await w.gone(id);
  assert.equal((await w.pf(other, ['msg', 'reply', letter, '--text', '定了'])).code, 0);
  await w.eventually(() => assert.match(w.latest(id).prompts.at(-1) ?? '', /定了/));
});

test('its answer goes to the session its starter goes on in, in another harness', T, async t => {
  const w = await world(t), id = await w.atRest();
  await w.gone(id);
  w.latest(w.parent).settle();
  const next = await w.switched(w.parent, '接着做', 'codex');
  w.latest(next).settle();
  await w.ask(next, id, '再看测试');
  await w.eventually(() => assert.match(w.latest(id).prompts.at(-1) ?? '', /再看测试/));
  w.latest(id).say('测试没问题。');
  w.latest(id).settle();
  await w.eventually(() => assert.ok(w.results(next).includes('测试没问题。')));
});

test('a timed session gives up its process at rest and continues on the next message, even after handover, harness switch or backup model; on-duty stays', T, async t => {
  const w = await world(t), { sessions } = w.services;
  const agent = await w.makeAgent({
    name: '定时闲退',
    prompt: '定时干活。',
    models: [{ harness: 'claude', model: { id: 'big' } }, { harness: 'pi', model: { provider: 'z', id: 'glm' } }],
  });
  await sessions.agents.change(owner, { action: 'timers', id: agent, on: true, timers: [
    { id: 't-idle', at: '09:00', zone: 'Asia/Shanghai', workspace: w.root, text: '查一下' },
  ] });
  const due = sessions.agents.read().timers![agent]!.timers[0]!.next!;
  await sessions.checkTimers(due + 1_000);
  const id = sessions.agents.read().timers![agent]!.timers[0]!.last!.session!;
  await w.eventually(() => assert.deepEqual(w.latest(id).prompts, ['查一下']));
  w.latest(id).say('查完了');
  w.latest(id).settle();
  await w.gone(id);

  assert.equal((await w.send(id, '接着查')).status, 200);
  await w.eventually(() => assert.equal(w.latest(id).prompts.at(-1), '接着查'));
  w.latest(id).say('又查完了');
  w.latest(id).settle();

  const handed = (await w.command(id, { type: 'handover', text: '接手继续' })).value.sessionId as string;
  assert.equal(w.listed().find(row => row.id === handed)?.timed, true);
  await w.eventually(() => assert.ok(w.latest(handed).prompts.length >= 1));
  w.latest(handed).settle();
  await w.gone(handed);

  const switched = await w.switched(handed, '换 codex', 'codex');
  assert.equal(w.listed().find(row => row.id === switched)?.timed, true);
  await w.eventually(() => assert.ok(w.latest(switched).prompts.length >= 1));
  w.latest(switched).settle();
  await w.gone(switched);

  const agent2 = await w.makeAgent({
    name: '定时备用闲退',
    prompt: '干活。',
    models: [{ harness: 'claude', model: { id: 'big' } }, { harness: 'pi', model: { provider: 'z', id: 'glm' } }],
  });
  await sessions.agents.change(owner, { action: 'timers', id: agent2, on: true, timers: [
    { id: 't-back', at: '10:00', zone: 'Asia/Shanghai', workspace: w.root, text: '跑备用' },
  ] });
  const due2 = sessions.agents.read().timers![agent2]!.timers[0]!.next!;
  await sessions.checkTimers(due2 + 1_000);
  const b1 = sessions.agents.read().timers![agent2]!.timers[0]!.last!.session!;
  await w.eventually(() => assert.deepEqual(w.latest(b1).prompts, ['跑备用']));
  w.latest(b1).raw({ type: 'prompt_error', errorMessage: '402: usage limit' });
  w.latest(b1).settle();
  w.latest(b1).raw({ type: 'prompt_done' });
  await w.eventually(() => assert.ok(w.listed().find(row => row.id === b1)?.modelOut?.next));
  const backup = (await w.command(b1, { type: 'next_model' })).value.sessionId as string;
  assert.equal(w.listed().find(row => row.id === backup)?.timed, true);
  await w.eventually(() => assert.ok(w.latest(backup).prompts.length >= 1));
  w.latest(backup).settle();
  await w.gone(backup);

  const duty = await w.makeAgent({ name: '值守不退', prompt: '值守。', models: [{ harness: 'claude' }] });
  await sessions.agents.change(owner, { action: 'change', id: duty, change: { onDuty: true } });
  await sessions.agents.change(owner, { action: 'timers', id: duty, on: true, timers: [
    { id: 't-duty-stay', at: '11:00', zone: 'Asia/Shanghai', workspace: w.root, text: '值守定时' },
  ] });
  const dueDuty = sessions.agents.read().timers![duty]!.timers[0]!.next!;
  await sessions.checkTimers(dueDuty + 1_000);
  const dutyId = sessions.agents.read().timers![duty]!.timers[0]!.last!.session!;
  await w.eventually(() => assert.equal(w.latest(dutyId).prompts.at(-1), '值守定时'));
  w.latest(dutyId).say('好了');
  w.latest(dutyId).settle();
  await delay(after * 3);
  assert.equal(w.runtime(dutyId), 'ready');
});
