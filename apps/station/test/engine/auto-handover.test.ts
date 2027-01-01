// carries: packages/session/src/agents.ts packages/session/src/service/auto-handover.ts packages/session/src/service/handover.ts packages/session/src/service/pages.ts packages/session/src/service/turns.ts packages/session/src/transcript-size.ts packages/contract/src/handover.ts
import assert from 'node:assert/strict';
import { truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, test, type TestContext } from 'node:test';
import { handoverPrompt, readHandover, type AgentHandover } from '@polyforge/contract';
import { owner } from '../../src/services.ts';
import { letterWorld } from './letter-world.ts';

const quiet = 3_500;
async function world(t: TestContext, messages = 6) {
  const w = await letterWorld(t), old = await w.session();
  w.lines.messages = messages; w.lines.megabytes = 0;
  const row = (id: string) => w.services.sessions.store.sessions.get(id)!;
  const shown = (id: string) => w.services.sessions.rows(owner).sessions.find(item => item.id === id)!.handover;
  const say = async (id: string, text = '改一下', answer = '好') => {
    await w.services.sessions.deliver(owner, { id, text });
    w.latest(id).say(answer);
    w.latest(id).settle();
  };
  const command = (id: string, input: Record<string, unknown>) => w.services.sessions.command(owner, { session: row(id), input, images: [], verify() {}, admitWrite() {} });
  const asked = (id: string) => w.live.filter(item => item.id === id).flatMap(item => item.prompts).filter(text => text.startsWith(handoverPrompt)).length;
  const writing = (id: string, times = 1) => w.eventually(() => assert.equal(asked(id), times));
  const note = (id: string, text = '做到一半') => { w.latest(id).say(text); w.latest(id).settle(); };
  const handed = async (id: string) => { await w.eventually(() => assert.ok(row(id).handedTo)); return row(id).handedTo!; };
  /** One turn below the line first: only then may the host do it. */
  const seenShort = async (id: string) => { await say(id); await w.eventually(() => assert.equal(row(id).shortSince, w.lines.since)); };
  const crossed = async (id: string) => { await seenShort(id); await say(id); await say(id); };
  const advised = (id: string) => assert.deepEqual(shown(id), { over: { messages: w.lines.messages } });
  return { w, old, row, shown, advised, say, command, asked, writing, note, handed, seenShort, crossed };
}

describe('a session that got too long', { concurrency: 30, timeout: 60_000 }, () => {
  test('one that crosses the line is handed over by itself with no page open, and says how far it is', async t => {
    const { w, old, row, shown, crossed, writing, note, handed } = await world(t);
    await crossed(old);
    assert.deepEqual(shown(old), { over: { messages: 6 }, step: 'waiting' });
    await writing(old);
    const { since, ...now } = shown(old)!;
    assert.deepEqual([now, Date.now() - since! < 5_000], [{ over: { messages: 6 }, step: 'writing' }, true]);
    note(old);
    const next = await handed(old);
    assert.deepEqual([row(old).archived, row(next).title, shown(old), shown(next)], [true, '修登录超时', undefined, undefined]);
    assert.equal(readHandover(w.latest(next).prompts[0]!)!.note, '做到一半');
  });

  test('the size of the record alone is a line too, and the record is never opened', async t => {
    const { w, row, shown, say, writing, note, handed } = await world(t, 0), pi = await w.session('pi', '大的');
    w.lines.megabytes = 300;
    const file = join(w.services.sessions.store.runtimeDir(pi), 'a.jsonl');
    writeFileSync(file, 'x');
    await say(pi); await w.eventually(() => assert.equal(row(pi).shortSince, 0));
    truncateSync(file, 312 * 1024 * 1024);
    await say(pi); await writing(pi);
    assert.deepEqual(shown(pi)!.over, { megabytes: 300 });
    w.lines.auto = false; w.lines.since = 1;
    w.latest(pi).settle();
    await w.eventually(() => assert.deepEqual(shown(pi), { over: { megabytes: 300 } }));
    assert.equal(row(pi).archived, undefined);
  });

  test('background work, a question, a started session and a letter come first', async t => {
    const { w, old, shown, asked, seenShort, writing, note, handed } = await world(t), other = await w.session('pi', '别的事');
    await seenShort(old);
    const child = await w.start(old, '--harness', 'claude', '--text', '看改动');
    await w.services.sessions.deliver(owner, { id: old, text: '跑一下' });
    w.latest(old).background('running');
    w.latest(old).say('在后台跑'); w.latest(old).say('等它'); w.latest(old).say('等'); w.latest(old).settle();
    await sleep(quiet);
    assert.deepEqual([asked(old), shown(old)!.step], [0, 'waiting']);
    w.latest(old).background('completed');
    await sleep(quiet);
    assert.equal(asked(old), 0, 'the started session still works');
    await w.ask(other, old, '一封信');
    await w.eventually(() => assert.match(w.latest(old).prompts.at(-1)!, /一封信/));
    w.latest(child).say('结论。'); w.latest(child).settle();
    await sleep(quiet);
    assert.equal(asked(old), 0, 'the letter is being answered');
    note(old, '回了');
    await w.eventually(() => assert.match(w.latest(old).prompts.at(-1)!, /结论。/));
    w.latest(old).say('知道了');
    w.latest(old).raw({ type: 'extension_ui_request', id: 'one', method: 'confirm', title: '可以吗', message: '改文件' });
    await sleep(quiet);
    assert.equal(asked(old), 0, 'a question waits for the user');
    w.latest(old).raw({ type: 'extension_ui_closed', id: 'one' });
    w.latest(old).settle();
    await writing(old); note(old); await handed(old);
  });

  test('waiting for a reply holds nothing back, and the reply reaches the new session', async t => {
    const { w, old, say, seenShort, writing, note, handed } = await world(t), other = await w.session('pi', '别的事');
    await seenShort(old);
    await w.ask(old, other, '帮我看一眼');
    await w.eventually(() => assert.match(w.latest(other).prompts.at(-1) ?? '', /帮我看一眼/));
    await say(old); await say(old); await writing(old); note(old);
    const next = await handed(old);
    const id = /message id=(\S+)/.exec(w.latest(other).prompts.at(-1)!)![1]!;
    const { code, stderr } = await w.pf(other, ['msg', 'reply', id, '--text', '看过了']);
    assert.equal(code, 0, stderr);
    w.latest(other).settle(); note(next, '接上了');
    await w.eventually(() => assert.ok(w.latest(next).prompts.some(text => text.includes('看过了'))));
  });

  test('a letter and a word of the user during the note go to the new session', async t => {
    const { w, old, crossed, command, writing, note, handed } = await world(t), other = await w.session('pi', '别的事');
    await crossed(old); await writing(old);
    await w.ask(other, old, '写的时候来的信');
    const refused = await command(old, { type: 'prompt', message: '等等', streamingBehavior: 'steer' }).catch(error => error);
    assert.match(JSON.stringify(refused.payload ?? refused.data ?? refused), /lifecycle/);
    note(old);
    const next = await handed(old);
    await assert.rejects(command(old, { type: 'prompt', message: '等等' }), /已交接/);
    note(next, '接上了');
    await w.eventually(() => assert.ok(w.latest(next).prompts.some(text => text.includes('写的时候来的信'))));
    assert.ok(!w.live.filter(item => item.id === old).some(item => item.prompts.some(text => text.includes('写的时候来的信'))));
  });

  test('letters that keep coming are each heard once', async t => {
    const { w, old, crossed, note, handed } = await world(t), other = await w.session('pi', '别的事');
    await crossed(old);
    let n = 0;
    const post = setInterval(() => { void w.services.mailbox.local({ kind: 'agent', address: `session:${other}` }).send({ to: `session:${old}`, text: `第 ${n++} 封。` }); }, 40);
    const answers = setInterval(() => { for (const item of w.live) if (w.services.sessions.hosts.get(item.id)?.status().running) note(item.id, '嗯'); }, 25);
    await sleep(3000); clearInterval(post);
    await handed(old);
    await sleep(3000); clearInterval(answers);
    for (let i = 0; i < n; i++) assert.equal(w.live.filter(item => item.id !== other).flatMap(item => item.prompts).filter(text => text.includes(`第 ${i} 封。`)).length, 1, `${i} of ${n}`);
  });

  test('pressed by the user it waits for the turn at work, below the line too, and needs no page', async t => {
    const { w, old, row, shown, command, asked, writing, note, handed } = await world(t, 100);
    await w.services.sessions.deliver(owner, { id: old, text: '改一下' });
    await command(old, { type: 'handover' });
    assert.deepEqual(shown(old), { step: 'waiting', byUser: true });
    await sleep(500);
    assert.equal(asked(old), 0);
    w.latest(old).raw({ type: 'background_task', taskId: 'c1', kind: 'cron', status: 'running', label: '跑测试' });
    note(old, '好');
    await writing(old);
    assert.equal(shown(old)!.step, 'writing');
    note(old);
    assert.equal(row(await handed(old)).title, '修登录超时');
  });

  test('cancelled while it waits, it is not handed over by itself', async t => {
    const { w, old, shown, advised, command, asked, seenShort } = await world(t);
    await seenShort(old);
    await w.services.sessions.deliver(owner, { id: old, text: '跑一下' });
    w.latest(old).background('running');
    for (const text of ['在后台跑', '等它', '等']) w.latest(old).say(text);
    w.latest(old).settle();
    assert.equal(shown(old)!.step, 'waiting');
    await command(old, { type: 'cancel_handover' });
    w.latest(old).background('completed');
    await sleep(quiet);
    assert.equal(asked(old), 0);
    advised(old);
  });

  test('cancelled while it writes, the old session goes on in the same process and is not handed over by itself', async t => {
    const { w, old, shown, advised, say, command, asked, crossed, writing, note, handed } = await world(t), other = await w.session('pi', '别的事');
    await crossed(old); await writing(old);
    await w.ask(other, old, '写的时候来的信');
    const runtimes = w.live.length;
    await command(old, { type: 'cancel_handover' });
    await w.eventually(() => advised(old));
    await w.eventually(() => assert.match(w.latest(old).prompts.at(-1)!, /写的时候来的信/));
    assert.equal(w.live.length, runtimes, 'the same process');
    note(old, '看了'); await say(old); await sleep(quiet);
    assert.equal(asked(old), 1);
    await w.services.sessions.deliver(owner, { id: old, text: '改一下' });
    await command(old, { type: 'handover' });
    assert.deepEqual(shown(old), { over: { messages: 6 }, step: 'waiting', byUser: true });
    await command(old, { type: 'cancel_handover' });
    note(old, '好'); await sleep(quiet);
    assert.equal(asked(old), 1);
    await command(old, { type: 'handover' });
    await writing(old, 2);
    w.latest(old).settle({ aborted: true });
    await w.eventually(() => advised(old));
    await command(old, { type: 'handover' });
    await writing(old, 3); note(old); await handed(old);
  });

  test('once the new session starts there is no cancelling', async t => {
    const { w, old, shown, command, crossed, writing, note, handed } = await world(t);
    await crossed(old); await writing(old);
    let go = () => {};
    w.slow.set('claude', new Promise(resolve => { go = resolve; }));
    note(old);
    await w.eventually(() => assert.equal(shown(old)?.step, 'moving'));
    await assert.rejects(command(old, { type: 'cancel_handover' }), /不能取消了/);
    go(); await handed(old);
  });

  test('a started session stays; switched off, the others are only advised; with no line there is nothing', async t => {
    const { w, old, row, shown, advised, say, asked, command } = await world(t);
    const child = await w.start(old, '--harness', 'claude', '--text', '看改动');
    for (let i = 0; i < 7; i++) w.latest(child).say('一段');
    w.latest(child).settle();
    shown(child);
    await sleep(quiet);
    assert.ok(w.services.sessions.store.tally(row(child))!.messages >= 6);
    assert.deepEqual([asked(child), shown(child)], [0, undefined]);
    await assert.rejects(command(child, { type: 'handover' }), /此会话不能交接/);
    note();
    function note() { w.latest(old).say('好'); w.latest(old).settle(); }
    await w.eventually(() => assert.equal(row(old).shortSince, 0));
    w.lines.auto = false; w.lines.since = 1;
    await say(old); await say(old); await say(old); await sleep(quiet);
    assert.equal(asked(old), 0); advised(old);
    w.lines.messages = 0;
    assert.equal(shown(old), undefined);
  });

  test('already past the line when the lines are set, or taken back, it is only advised', async t => {
    const { w, old, row, shown, say, asked, writing, note, handed } = await world(t, 0);
    for (let i = 0; i < 4; i++) await say(old);
    w.lines.messages = 6; w.lines.since = 7;
    await say(old); await sleep(quiet);
    assert.deepEqual([asked(old), shown(old)], [0, { over: { messages: 6 } }]);
    w.lines.messages = 100; w.lines.since = 8;
    await say(old); await w.eventually(() => assert.equal(row(old).shortSince, 8));
    w.lines.messages = 14;
    await say(old); await writing(old); note(old); await handed(old);
    await w.services.sessions.patch(owner, { id: old, archived: false });
    assert.equal(row(old).shortSince, undefined);
    await say(old); await sleep(quiet);
    assert.deepEqual([asked(old), shown(old)!.step], [1, undefined]);
  });

  test('handed over with the note of the user and taken back, it is only advised and no longer says why it failed before', async t => {
    const { w, old, advised, say, command, asked, writing, seenShort, handed } = await world(t);
    await command(old, { type: 'handover' });
    await writing(old); w.latest(old).settle();
    await seenShort(old); await say(old); await say(old);
    await command(old, { type: 'handover', text: '还差一条测试' });
    await handed(old);
    await w.services.sessions.patch(owner, { id: old, archived: false });
    advised(old);
    await say(old); await sleep(quiet);
    assert.equal(asked(old), 1); advised(old);
  });

  test('not counted yet after a restart, it is neither seen as short nor handed over', async t => {
    const { w, old, row, shown, say, asked } = await world(t, 0);
    for (let i = 0; i < 4; i++) await say(old);
    await w.restart({ stop: true });
    await w.services.sessions.resume(owner, { id: old });
    w.lines.messages = 6;
    const { store } = w.services.sessions, tally = store.tally.bind(store);
    store.tally = () => undefined;
    await say(old); await sleep(quiet);
    assert.deepEqual([row(old).shortSince, shown(old)], [undefined, undefined]);
    store.tally = tally;
    await say(old); await sleep(quiet);
    assert.deepEqual([asked(old), shown(old)!.step], [0, undefined]);
  });

  for (const [name, end, reason] of [
    ['nothing said', (w: any, id: string) => w.latest(id).settle(), /^什么都没写$/],
    ['an error', (w: any, id: string) => { w.latest(id).raw({ type: 'prompt_error', errorMessage: 'API Error: 500' }); w.latest(id).settle(); }, /^API Error: 500$/],
    ['no new session', (w: any, id: string) => { w.broken.add('claude'); w.latest(id).say('说明'); w.latest(id).settle(); }, /^会话进程没起来$/],
    ['its process gone', (w: any, id: string) => w.latest(id).crash(), /^写说明时进程退出了$/],
  ] as const) test(`tried once, then only advised with the reason: ${name}`, async t => {
    const { w, old, row, shown, say, asked, crossed, writing, command, note, handed } = await world(t);
    await crossed(old); await writing(old);
    await end(w, old);
    await w.eventually(() => assert.match(shown(old)!.failed ?? '', reason));
    assert.deepEqual([shown(old)!.step, row(old).archived, w.services.sessions.store.sessions.size], [undefined, undefined, 1]);
    w.broken.clear();
    await command(old, { type: 'prompt', message: '接着改' });
    await w.eventually(() => assert.equal(w.latest(old).prompts.at(-1), '接着改'));
    w.latest(old).say('好'); w.latest(old).settle(); await sleep(quiet);
    assert.equal(asked(old), 1);
    assert.match(shown(old)!.failed ?? '', reason, 'the button still says why');
    await command(old, { type: 'handover' });
    await writing(old, 2); note(old); await handed(old);
  });

  test('asked for below the line, why it came to nothing stays until the user goes on', async t => {
    const { w, old, shown, command, writing } = await world(t, 100), other = await w.session('pi', '别的事');
    await command(old, { type: 'handover' });
    await writing(old); w.latest(old).settle();
    await w.eventually(() => assert.deepEqual(shown(old), { failed: '什么都没写' }));
    await w.ask(other, old, '一封信');
    await w.eventually(() => assert.match(w.latest(old).prompts.at(-1)!, /一封信/));
    w.latest(old).say('回了'); w.latest(old).settle();
    await sleep(quiet);
    assert.deepEqual(shown(old), { failed: '什么都没写' });
    await command(old, { type: 'prompt', message: '接着改' });
    assert.equal(shown(old), undefined);
  });

  for (const [name, stop] of [
    ['deleted', (w: any, id: string) => w.services.sessions.erase(owner, { id, removeWorktrees: false })],
    ['archived', (w: any, id: string) => w.services.sessions.patch(owner, { id, archived: true })],
  ] as const) test(`${name} while it waits, it is not begun again`, async t => {
    const { w, old, command, asked, shown } = await world(t);
    await w.services.sessions.deliver(owner, { id: old, text: '改一下' });
    await command(old, { type: 'handover' });
    await stop(w, old);
    await sleep(500);
    assert.equal(asked(old), 0);
    if (!w.services.sessions.store.sessions.has(old)) return;
    await w.services.sessions.patch(owner, { id: old, archived: false });
    assert.equal(shown(old), undefined);
  });

  test('timers that end with their process start nothing, and neither does a process that comes back', async t => {
    const { w, old, command, asked, seenShort, advised } = await world(t);
    await seenShort(old);
    await w.services.sessions.deliver(owner, { id: old, text: '定时跑' });
    w.latest(old).raw({ type: 'background_task', taskId: 'c1', kind: 'cron', status: 'running', label: '跑测试' });
    for (const text of ['一', '二', '三']) w.latest(old).say(text);
    w.latest(old).settle();
    await sleep(quiet);
    advised(old);
    await command(old, { type: 'reload' });
    await sleep(quiet);
    assert.equal(asked(old), 0); advised(old);
  });

  test('held up by another command when its time comes, it begins as soon as that is done', async t => {
    const { w, old, crossed, writing, note, handed, asked } = await world(t);
    await crossed(old);
    let go = () => {};
    const fork = w.services.sessions.hosts.get(old)!.fork(() => new Promise<void>(resolve => { go = resolve; }));
    await sleep(quiet);
    assert.equal(asked(old), 0);
    go(); await fork;
    await writing(old); note(old); await handed(old);
  });

  test('a new session that did not start is tried again with the note at hand', async t => {
    const { w, old, shown, asked, crossed, writing, command, note, handed } = await world(t);
    await crossed(old); await writing(old);
    w.broken.add('claude'); note(old, '写好的说明');
    await w.eventually(() => assert.ok(shown(old)!.failed));
    w.broken.clear();
    await command(old, { type: 'handover' });
    const next = await handed(old);
    assert.deepEqual([asked(old), readHandover(w.latest(next).prompts[0]!)!.note], [1, '写好的说明']);
  });

  test('after a round that was stopped or failed nothing starts by itself, after a good one it does', async t => {
    const { w, old, row, advised, say, asked, crossed, writing, note, handed } = await world(t);
    await seen();
    async function seen() { await say(old); await w.eventually(() => assert.equal(row(old).shortSince, 0)); await say(old); }
    await w.services.sessions.deliver(owner, { id: old, text: '改一下' });
    w.latest(old).say('一半'); w.latest(old).settle({ aborted: true });
    await sleep(quiet);
    assert.equal(asked(old), 0); advised(old);
    await w.services.sessions.deliver(owner, { id: old, text: '再来' });
    w.latest(old).raw({ type: 'prompt_error', errorMessage: 'API Error: 500' }); w.latest(old).settle();
    await sleep(quiet);
    assert.equal(asked(old), 0); advised(old);
    await say(old); await writing(old); note(old); await handed(old);
  });

  test('pressed while its process starts or it is being forked, it goes on as soon as that is done', async t => {
    const { w, old, shown, say, command, writing, note, handed } = await world(t, 0);
    await say(old); await sleep(quiet);
    const host = w.services.sessions.hosts.get(old)!;
    let go = () => {};
    const fork = host.fork(() => new Promise<void>(resolve => { go = resolve; }));
    await command(old, { type: 'handover' });
    await sleep(300);
    assert.deepEqual(shown(old), { step: 'waiting', byUser: true });
    go(); await fork;
    await writing(old); note(old); await handed(old);
    const cold = await w.session('claude', '没开着的'); await say(cold);
    await w.restart({ stop: true });
    await w.services.sessions.resume(owner, { id: cold });
    await w.services.sessions.command(owner, { session: w.services.sessions.store.sessions.get(cold)!, input: { type: 'handover' }, images: [], verify() {}, admitWrite() {} });
    await writing(cold); note(cold); await handed(cold);
  });

  test('switched off while the note is written, nothing is handed over', async t => {
    const { w, old, row, shown, crossed, writing, note } = await world(t);
    await crossed(old); await writing(old);
    w.lines.auto = false; w.lines.since = 9;
    note(old);
    await w.eventually(() => assert.equal(shown(old)!.step, undefined));
    assert.deepEqual([row(old).archived, shown(old)!.failed, w.services.sessions.store.sessions.size], [undefined, undefined, 1]);
  });

  test('stopped during the note, the host tries again after the next round', async t => {
    const { w, old, row, advised, say, crossed, writing, note, handed } = await world(t);
    await crossed(old); await writing(old);
    w.latest(old).say('写了一半');
    await w.restart({ stop: true });
    await sleep(500);
    await w.eventually(() => advised(old));
    assert.equal(row(old).shortSince, 0);
    await w.services.sessions.resume(owner, { id: old });
    await say(old); await writing(old, 2); note(old); await handed(old);
  });

  test('killed while the new session starts, it is only advised and no second one opens', async t => {
    const { w, old, row, shown, say, asked, crossed, writing, note } = await world(t);
    await crossed(old); await writing(old);
    let go = () => {};
    w.slow.set('claude', new Promise(resolve => { go = resolve; }));
    note(old);
    await w.eventually(() => assert.equal(w.services.sessions.store.sessions.size, 2));
    await w.restart();
    w.slow.clear(); go();
    await w.services.sessions.resume(owner, { id: old });
    await say(old); await sleep(quiet);
    assert.deepEqual([asked(old), row(old).archived, shown(old)!.step, shown(old)!.failed], [1, undefined, undefined, undefined]);
  });

  test('stopped while the new session starts, that one is gone and nothing is called a failure', async t => {
    const { w, old, advised, crossed, writing, note } = await world(t);
    await crossed(old); await writing(old);
    let go = () => {};
    w.slow.set('claude', new Promise(resolve => { go = resolve; }));
    note(old);
    const { hosts, store } = w.services.sessions;
    await w.eventually(() => assert.equal(store.sessions.size, 2));
    const closed = [...hosts.values()].map(host => host.close());
    go(); await Promise.all(closed); await sleep(300);
    assert.equal(store.sessions.size, 1); advised(old);
  });

  async function agents(t: TestContext, host: { messages?: number; megabytes?: number }) {
    const { w, row, ...rest } = await world(t);
    Object.assign(w.lines, { messages: 0, ...host });
    const { sessions } = w.services;
    return { w, row, ...rest,
      make: () => w.makeAgent({ name: '开发', prompt: '改代码。', models: [{ harness: 'pi' }] }),
      set: (id: string, handover: AgentHandover) => sessions.agents.change(owner, { action: 'change', id, change: { handover } }),
      open: async (agent: string) => {
        const { sessionId: id } = await sessions.ensure(owner, { agent, cwd: w.root });
        await sessions.resume(owner, { id });
        return id;
      },
      size: (id: string, megabytes: number) => {
        const file = join(sessions.store.runtimeDir(id), 'a.jsonl');
        writeFileSync(file, 'x'); truncateSync(file, megabytes * 1024 * 1024);
      },
      /** One turn after which the host has seen it below the lines it has now. */
      short: async (id: string) => {
        const before = row(id).shortSince;
        await rest.say(id);
        await w.eventually(() => assert.notEqual(row(id).shortSince, before));
      } };
  }

  test('a session of an agent hands over by the lines of that agent', async t => {
    const { w, row, shown, say, asked, writing, note, handed, make, set, open, size, short } = await agents(t, { megabytes: 300 });
    const agent = await make(), plain = await w.session('pi', '普通的');
    await set(agent, { megabytes: 10 });
    const first = await open(agent);
    for (const id of [plain, first]) { size(id, 1); await short(id); size(id, 12); await say(id); }
    await writing(first);
    assert.deepEqual(shown(first)!.over, { megabytes: 10 });
    note(first);
    const next = await handed(first);
    assert.equal(row(next).agent!.id, agent);
    note(next, '接上了');
    size(next, 1); await short(next); size(next, 12); await say(next);
    await writing(next);
    assert.deepEqual([shown(next)!.over, asked(plain), shown(plain)], [{ megabytes: 10 }, 0, undefined]);
  });

  test('an agent may only be advised where the host does it, and the other way round; what it leaves open follows the host', async t => {
    const { w, shown, say, asked, writing, make, set, open, short } = await agents(t, { messages: 6 });
    const advised = await make(), itself = await make();
    await set(advised, { auto: false });
    await set(itself, { auto: true });
    const one = await open(advised), two = await open(itself);
    await short(one); await say(one); await say(one); await sleep(quiet);
    assert.deepEqual([asked(one), shown(one)], [0, { over: { messages: 6 } }]);
    w.lines.auto = false;
    await short(two); await say(two); await say(two); await writing(two);
    w.lines.messages = 5;
    assert.deepEqual([shown(one), shown(two)!.over], [{ over: { messages: 5 } }, { messages: 5 }]);
    w.lines.messages = 0; w.lines.megabytes = 0;
    assert.equal(shown(one), undefined);
  });

  test('new lines of an agent only offer it to a session already past them', async t => {
    const { shown, say, asked, make, set, open, size, short } = await agents(t, { megabytes: 300 }), agent = await make(), id = await open(agent);
    size(id, 12); await short(id);
    await set(agent, { megabytes: 10 });
    await say(id); await sleep(quiet);
    assert.deepEqual([asked(id), shown(id)], [0, { over: { megabytes: 10 } }]);
  });

  test('lines made smaller in the draft of an agent, then saved, only offer it to a session already past them', async t => {
    const { w, shown, say, asked, make, set, open, size, short } = await agents(t, { megabytes: 300 }), agent = await make(), { agents: { change } } = w.services.sessions;
    await set(agent, { megabytes: 100 });
    const id = await open(agent);
    size(id, 12); await short(id);
    await change(owner, { action: 'draft', id: agent });
    await change(owner, { action: 'draft-change', id: agent, change: { handover: { megabytes: 10 } } });
    await change(owner, { action: 'draft-save', id: agent });
    await say(id); await sleep(quiet);
    assert.deepEqual([asked(id), shown(id)], [0, { over: { megabytes: 10 } }]);
  });

  test('an agent whose lines are emptied leaves its sessions to those of the host, which only offer it', async t => {
    const { shown, say, asked, make, set, open, size, short } = await agents(t, { megabytes: 10 }), agent = await make();
    await set(agent, { megabytes: 100 });
    const id = await open(agent);
    size(id, 12); await short(id);
    assert.equal(shown(id), undefined);
    await set(agent, {});
    await say(id); await sleep(quiet);
    assert.deepEqual([asked(id), shown(id)], [0, { over: { megabytes: 10 } }]);
  });

  test('an agent saved with a new name and the same lines still hands over by itself', async t => {
    const { w, say, writing, make, set, open, size, short } = await agents(t, { megabytes: 300 }), agent = await make(), { agents: { change } } = w.services.sessions;
    await set(agent, { megabytes: 10 });
    const id = await open(agent);
    size(id, 1); await short(id);
    await change(owner, { action: 'draft', id: agent });
    await change(owner, { action: 'draft-change', id: agent, change: { name: '开发二号' } });
    await change(owner, { action: 'draft-save', id: agent });
    size(id, 12); await say(id); await writing(id);
  });

  test('an agent deleted leaves its sessions to the lines of the host, which only offer it', async t => {
    const { w, shown, say, asked, make, set, open, size, short } = await agents(t, { megabytes: 300 }), agent = await make();
    await set(agent, { megabytes: 100 });
    w.lines.megabytes = 10; w.lines.since = Date.now() + 1;
    const id = await open(agent);
    size(id, 12); await short(id);
    assert.equal(shown(id), undefined);
    await w.services.sessions.agents.change(owner, { action: 'delete', id: agent });
    assert.deepEqual(shown(id), { over: { megabytes: 10 } });
    await say(id); await sleep(quiet);
    assert.deepEqual([asked(id), shown(id)], [0, { over: { megabytes: 10 } }]);
  });

  test('with the file of the agents unreadable the list still answers, by the lines of the host', async t => {
    const { w, shown, make, set, open, size, short } = await agents(t, { megabytes: 300 }), agent = await make(), id = await open(agent);
    size(id, 12); await short(id);
    await set(agent, { megabytes: 10 });
    assert.deepEqual(shown(id), { over: { megabytes: 10 } });
    writeFileSync(join(w.root, 'state', 'agents.json'), '{');
    assert.equal(shown(id), undefined);
  });

  for (const harness of ['pi', 'claude', 'codex', 'antigravity'] as const) test(`every harness goes by the same line, and a timer holds it back: ${harness}`, async t => {
    const { w, row, shown, say, asked, seenShort, writing, note, handed } = await world(t), id = await w.session(harness, '同一件事');
    await seenShort(id);
    const timer = (status: string) => w.latest(id).raw({ type: 'background_task', taskId: 'c1', kind: 'cron', status, label: '跑测试' });
    timer('running'); await say(id); await say(id); await sleep(quiet);
    assert.deepEqual([asked(id), shown(id)], [0, { over: { messages: 6 } }]);
    timer('completed'); await say(id); await writing(id); note(id);
    assert.equal(row(await handed(id)).harness, harness);
  });

  test('a handover note cut off at the output limit fails with a Chinese reason and can be retried', async t => {
    const { w, old, row, shown, crossed, command, writing, note, handed } = await world(t);
    await crossed(old);
    await writing(old);
    w.latest(old).say('半截交接说明');
    w.latest(old).settle({ truncated: true });
    await w.eventually(() => assert.deepEqual(shown(old), {
      over: { messages: 6 },
      failed: '写说明时输出到上限被截断，可以再交接一次',
    }));
    assert.equal(row(old).archived, undefined);
    await command(old, { type: 'handover' });
    await writing(old, 2);
    note(old, '完整交接说明');
    const next = await handed(old);
    assert.equal(readHandover(w.latest(next).prompts[0]!)!.note, '完整交接说明');
  });
});
