// carries: packages/messaging/src/liaison.ts packages/messaging/src/local-mail.ts packages/messaging/src/post-office.ts apps/pf/src/verbs/msg/index.ts apps/station/src/services.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { passedTo } from '@polyforge/contract';
import { owner } from '../../src/services.ts';
import { liaisonWorld } from './liaison-world.ts';

const T = { timeout: 30_000 };

async function woken(t: Parameters<typeof liaisonWorld>[0]) {
  const w = await liaisonWorld(t), share = await w.session(w.app, '分享权限'), deploy = await w.session(w.app, '旧部署');
  await w.turn();
  const asked = await w.write('分享链接的权限改好了吗');
  await w.turn();
  const liaison = w.liaison()!;
  await w.reads(liaison, 'id=came:red:');
  return { w, share, deploy, asked, liaison, pass: (id: string, to: string, ...rest: string[]) => w.pf(liaison, ['--profile', 'red', 'msg', 'pass', id, '--to', `agent:${to}@localhost`, ...rest]) };
}
const said = (result: { code: number; stdout: string; stderr: string }) => [result.code, result.stderr];

test('a passed letter opens a session that is not running, and its answer goes to the one who wrote', T, async t => {
  const { w, share, asked, pass } = await woken(t);
  const { hubs, write, turn } = w, more = await write('还有，外部的人能看吗', { reply: asked });
  await turn();
  const done = await pass(asked, share, '--text', '你正在改这一块');
  assert.deepEqual([done.code, passedTo(done.stdout)], [0, [share]]);
  await w.eventually(() => assert.equal(w.prompts(share).length, 1));
  const [text] = w.prompts(share);
  for (const words of ['接口联调', '分享链接的权限改好了吗', '还有，外部的人能看吗', '附言：\n| 你正在改这一块', `pf --profile red msg reply ${more} --text`]) {
    assert.ok(text!.includes(words), words);
  }
  assert.doesNotMatch(text!, /\.md/);
  assert.deepEqual(await w.unhandled(), []);
  assert.deepEqual(said(await w.pf(share, ['--profile', 'red', 'msg', 'reply', more, '--text', '改好了，外部的人看不到'])), [0, '']);
  const answer = hubs.red.letters.at(-1)!;
  assert.deepEqual([answer.text, answer.from_agent, answer.conversation.to.agent], ['改好了，外部的人看不到', `agent:${share}`, `agent:${share}`]);
  await turn();
  assert.deepEqual(await w.unhandled(), []);
});

test('what comes before the answer goes straight to the session, alone; what AIHub brings again is not read twice', T, async t => {
  const { w, share, asked, liaison, pass } = await woken(t);
  await pass(asked, share);
  await w.eventually(() => assert.equal(w.prompts(share).length, 1));
  w.settleAll();
  const came = () => w.prompts(liaison).filter(text => text.includes('id=came:')).length, before = came(), second = await w.write('我这边等着用', { reply: asked });
  await w.turn();
  await w.eventually(() => assert.equal(w.prompts(share).length, 2));
  assert.ok(w.prompts(share)[1]!.includes('我这边等着用') && !w.prompts(share)[1]!.includes('分享链接的权限改好了吗'));
  assert.equal(came(), before);
  w.settleAll();
  await w.pf(share, ['--profile', 'red', 'msg', 'reply', asked, '--text', '改好了']);
  await w.turn();
  await w.turn();
  assert.equal(w.hubs.red.letters.find(({ id }) => id === second)!.delivered_at, 'now');
  assert.equal(w.prompts(share).length, 2);
  const third = await w.write('谢谢', { reply: second });
  await w.turn();
  await w.eventually(() => assert.ok(w.prompts(share)[2]?.includes(third)));
});

test('passing twice writes one letter, also when the host stopped in between', T, async t => {
  const { w, share, deploy, asked, pass } = await woken(t);
  await Promise.all([pass(asked, share), pass(asked, share)]);
  const letters = (id: string) => w.services.mailbox.lettersIn(`session:${id}`).filter(row => row.id.startsWith('passed:'));
  assert.equal(letters(share).length, 1);
  w.settleAll();
  await pass(asked, deploy);
  for (const hub of ['red', 'blue']) w.services.office.detach(hub);
  await w.restart({ stop: true, ready: () => { w.connect(); } });
  await w.turn();
  assert.deepEqual(said(await pass(asked, deploy)), [0, '']);
  assert.equal(letters(deploy).length, 1);
  assert.deepEqual(await w.unhandled(), []);
});

test('one id at two AIHubs: the pass and the answer both go to the one that is named', T, async t => {
  const { w, share, liaison } = await woken(t);
  await w.turn('blue');
  for (const hub of ['red', 'blue'] as const) await w.write(`${hub} 的`, { id: 'msg_same', hub });
  await w.turn();
  await w.turn('blue');
  assert.match((await w.pf(liaison, ['msg', 'pass', 'msg_same', '--to', `agent:${share}@localhost`])).stderr, /--profile/);
  for (const hub of ['blue', 'red'] as const) {
    assert.deepEqual(said(await w.pf(liaison, ['--profile', hub, 'msg', 'pass', 'msg_same', '--to', `agent:${share}@localhost`])), [0, '']);
    assert.deepEqual(said(await w.pf(share, ['--profile', hub, 'msg', 'reply', 'msg_same', '--text', `答 ${hub}`])), [0, '']);
    assert.equal(w.hubs[hub].letters.at(-1)!.text, `答 ${hub}`);
  }
});

test('the liaison answers the letter of the AIHub it names, though it holds one of that id from another', T, async t => {
  const { w, liaison } = await woken(t);
  await w.turn('blue');
  await w.turn('blue');
  await w.write('蓝的，直接问你', { id: 'msg_same', to: liaison, hub: 'blue' });
  await w.write('红的', { id: 'msg_same' });
  await w.turn('blue');
  await w.turn();
  assert.deepEqual(said(await w.pf(liaison, ['--profile', 'red', 'msg', 'reply', 'msg_same', '--text', '答红的'])), [0, '']);
  assert.deepEqual([w.hubs.red, w.hubs.blue].map(hub => hub.letters.at(-1)!.text), ['答红的', '蓝的，直接问你']);
});

test('passed on again, the second session gets it and has it', T, async t => {
  const { w, share, deploy, asked, pass } = await woken(t);
  await pass(asked, share);
  await pass(asked, deploy);
  await w.eventually(() => assert.equal(w.prompts(deploy).length, 1));
  await w.write('在吗', { reply: asked });
  w.settleAll();
  await w.turn();
  await w.eventually(() => assert.equal(w.prompts(deploy).length, 2));
  assert.equal(w.prompts(share).length, 1);
});

test('only the liaison passes, and only to a session that can answer and works on a project of both', T, async t => {
  const { w, share, asked, pass } = await woken(t);
  const loose = await w.session(w.other, '别处的'), secret = await w.session(w.side, '私下的项目'), gone = await w.session(w.app, '归档的');
  for (const id of [loose, secret, gone]) w.services.sessions.store.update(w.services.sessions.store.sessions.get(id)!, { firstMessage: '在做' });
  await w.services.sessions.patch(owner, { id: gone, archived: true });
  await w.services.sessions.resume(owner, { id: share });
  assert.match((await w.pf(share, ['--profile', 'red', 'msg', 'pass', asked, '--to', `agent:${share}@localhost`])).stderr, /AUTH-403: 只有联络员能转信/);
  assert.match((await pass(asked, loose)).stderr, /没有绑 AIHub「red」/);
  assert.match((await pass(asked, secret)).stderr, /对方都不在里面/);
  assert.notEqual((await pass(asked, gone)).code, 0);
  assert.deepEqual(await w.unhandled(), ['分享链接的权限改好了吗']);
  const { rows } = (await w.services.liaison.list({ pending: 1, away: 0, local: 0, done: 0 }, true)).groups.pending!;
  await w.services.liaison.pass({ id: rows[0]!.id, to: secret, profile: 'red' });
  assert.deepEqual(await w.unhandled(), []);
});

test('a letter of this host whose session is gone is passed and answered too', T, async t => {
  const { w, share, deploy, liaison } = await woken(t);
  const lost = await w.session(w.app, '走了的');
  w.services.sessions.store.update(w.services.sessions.store.sessions.get(lost)!, { firstMessage: '在做' });
  await w.services.sessions.resume(owner, { id: deploy });
  const { id } = JSON.parse((await w.pf(deploy, ['--json', 'msg', 'send', '--to', `agent:${lost}@localhost`, '--text', '端口改了吗'])).stdout);
  w.settleAll();
  await w.services.sessions.patch(owner, { id: lost, archived: true });
  await w.turn();
  assert.ok((await w.unhandled()).includes('端口改了吗'));
  assert.deepEqual(said(await w.pf(liaison, ['msg', 'pass', id, '--to', `agent:${share}@localhost`])), [0, '']);
  await w.eventually(() => assert.ok(w.prompts(share).at(-1)?.includes(`pf msg reply ${id}`)));
  assert.deepEqual(said(await w.pf(share, ['msg', 'reply', id, '--text', '没改'])), [0, '']);
  await w.reads(deploy, '没改');
  assert.equal((await w.unhandled()).includes('端口改了吗'), false);
});

test('a private session at work on a teammate\'s letter hands out tasks without its user\'s word, whether the letter was passed or came straight to it', T, async t => {
  const { w, share, deploy, asked, pass } = await woken(t);
  const heads = async (id: string) => {
    const child = await w.start(id, '--agent', 'review', '--text', '看改动');
    return w.latest(child).prompts[0]!.split('\n', 1)[0]!;
  };
  await pass(asked, share);
  await w.reads(share, '分享链接的权限改好了吗');
  assert.match(w.latest(share).prompts.at(-1)!, /^\[local message id=passed:red:\S+ from=\S+ source=system own=no owner="[^"]+" name="接口联调"/);
  await w.write('直接问旧部署', { to: deploy });
  await w.turn();
  await w.reads(deploy, '直接问旧部署');
  for (const id of [share, deploy]) {
    assert.match(await heads(id), / own=yes name=/);
    const child = w.live.at(-1)!;
    w.latest(id).settle();
    child.say('看完了');
    child.settle();
    await w.eventually(() => assert.match(w.latest(id).prompts.at(-1)!, /^\[local message id=result:/));
    assert.match(await heads(id), / own=yes name=/);
  }
});

test('a letter of this host passed on and back is with the last one it was passed to', T, async t => {
  const { w, share, deploy, liaison } = await woken(t);
  const asker = await w.session(w.app, '发信的');
  await w.services.sessions.resume(owner, { id: asker });
  const { id } = JSON.parse((await w.pf(asker, ['--json', 'msg', 'send', '--to', `agent:${liaison}@localhost`, '--text', '谁管登录'])).stdout);
  for (const to of [share, deploy, share]) {
    assert.deepEqual(said(await w.pf(liaison, ['msg', 'pass', id, '--to', `agent:${to}@localhost`])), [0, '']);
    await setTimeout(2);
  }
  await w.pf(asker, ['msg', 'reply', id, '--text', '很急']);
  await w.reads(share, '很急');
  w.settleAll();
  assert.deepEqual([share, deploy].map(reader => w.prompts(reader).filter(text => text.includes('很急')).length), [1, 0]);
});

test('a session of this host writes to the liaison itself: the letter waits in the list, is passed, answered, and what follows goes to who has it', T, async t => {
  const { w, share, deploy, liaison } = await woken(t);
  await w.services.sessions.resume(owner, { id: deploy });
  const { id } = JSON.parse((await w.pf(deploy, ['--json', 'msg', 'send', '--to', `agent:${liaison}@localhost`, '--text', '谁管登录'])).stdout);
  assert.ok((await w.unhandled()).includes('谁管登录'));
  assert.deepEqual(said(await w.pf(liaison, ['msg', 'pass', id, '--to', `agent:${share}@localhost`])), [0, '']);
  assert.equal((await w.unhandled()).includes('谁管登录'), false);
  await w.reads(share, '谁管登录');
  const more = JSON.parse((await w.pf(deploy, ['--json', 'msg', 'reply', id, '--text', '很急'])).stdout);
  await w.turn();
  await w.reads(share, '很急');
  w.settleAll();
  await w.turn();
  const got = (reader: string) => w.prompts(reader).filter(text => text.includes('很急')).length;
  assert.deepEqual([got(share), got(liaison)], [1, 0]);
  assert.deepEqual(said(await w.pf(share, ['msg', 'reply', more.id, '--text', '我管'])), [0, '']);
  await w.reads(deploy, '我管');
  assert.equal((await w.unhandled()).includes('谁管登录'), false);
});

test('a local letter passed by the liaison carries authority unless its writer was working for a teammate', T, async t => {
  const { w, share, deploy, liaison } = await woken(t);
  await w.services.sessions.patch(owner, { id: share, public: true });
  await w.services.sessions.resume(owner, { id: deploy });
  const start = async (from: string) => {
    const id = await w.start(from, '--agent', 'review', '--text', '看改动');
    return { head: w.latest(id).prompts[0]!.split('\n', 1)[0]!, task: w.services.mailbox.lettersIn(`session:${id}`)[0]! };
  };

  await w.services.sessions.deliver(owner, { id: deploy, text: '先做自己的' });
  const ownSent = JSON.parse((await w.pf(deploy, ['--json', 'msg', 'send', '--to', `agent:${liaison}@localhost`, '--text', '帮我转一下自己的'])).stdout) as { id: string };
  assert.deepEqual(said(await w.pf(liaison, ['msg', 'pass', ownSent.id, '--to', `agent:${share}@localhost`])), [0, '']);
  await w.reads(share, '帮我转一下自己的');
  assert.match((await start(share)).head, / task=yes /);
  w.latest(share).settle();

  await w.write('队友来信', { to: deploy });
  await w.turn();
  w.latest(deploy).settle();
  await w.reads(deploy, '队友来信');
  const mateSent = JSON.parse((await w.pf(deploy, ['--json', 'msg', 'send', '--to', `agent:${liaison}@localhost`, '--text', '帮我转一下队友的'])).stdout) as { id: string };
  assert.deepEqual(said(await w.pf(liaison, ['msg', 'pass', mateSent.id, '--to', `agent:${share}@localhost`])), [0, '']);
  await w.reads(share, '帮我转一下队友的');
  const fromMate = await start(share);
  assert.doesNotMatch(fromMate.head, / task=yes /);
  assert.equal(fromMate.task.forMate, true);
});
