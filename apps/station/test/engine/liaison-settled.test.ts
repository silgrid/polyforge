// carries: packages/messaging/src/liaison.ts packages/messaging/src/liaison-settled.ts packages/messaging/src/local-mail.ts apps/station/src/faces/local.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentRound } from '@polyforge/contract';
import { localPages } from '../../src/faces/local.ts';
import { owner } from '../../src/services.ts';
import { serveRoute } from '../data-routes.ts';
import { signedIn } from '../faces/accounts-page.ts';
import { talkingWorld } from './liaison-world.ts';

const T = { timeout: 40_000 };
const red = ['--profile', 'red'];

type World = Awaited<ReturnType<typeof talkingWorld>>;

const takeBack = (w: World, { id, profile, lastId }: AgentRound) => w.services.liaison.mark(id, false, profile, lastId);
const titles = async (w: World) => [await w.unhandled(), (await w.settled()).map(({ title }) => title)];

async function refused(answer: Promise<{ code: number; stderr: string }>, why: RegExp) {
  const { code, stderr } = await answer;
  assert.notEqual(code, 0);
  assert.match(stderr, why);
}

test('what the liaison closes leaves the list and can be taken back, after which it leaves it alone, also as a new session', T, async t => {
  const w = await talkingWorld(t);
  const id = await w.arrives('已经合并，不用再看');
  assert.deepEqual(await titles(w), [['已经合并，不用再看'], []]);
  assert.equal((await w.done(id, ...red)).code, 0);
  assert.deepEqual(await titles(w), [[], ['已经合并，不用再看']]);
  await w.restart({ stop: true });
  w.connect();
  await w.turn();
  await w.turn();
  assert.deepEqual(await titles(w), [[], ['已经合并，不用再看']]);

  const [round] = await w.settled();
  await takeBack(w, round!);
  await w.turn();
  await w.turn();
  assert.deepEqual(await titles(w), [['已经合并，不用再看'], []]);
  assert.equal((await w.list()).groups.pending!.rows[0]!.undone, true);
  await refused(w.done(id, ...red), /用户撤销过/);
  const first = w.liaison()!;
  assert.equal(w.told(first).filter(text => text.includes(id)).length, 1);

  const share = await w.session(w.app, '分享权限');
  const next = await w.restartLiaison(first);
  await w.restart({ stop: true });
  w.connect();
  await w.turn();
  await w.services.sessions.resume(owner, { id: next });
  await refused(w.done(id, ...red), /用户撤销过/);
  await refused(w.pf(next, [...red, 'msg', 'pass', id, '--to', `agent:${share}@localhost`]), /用户撤销过/);
  assert.equal(w.told(next).filter(text => text.includes(id)).length, 0);
  await w.services.liaison.mark(round!.id, true, round!.profile, id);
  await w.turn();
  assert.deepEqual(await titles(w), [[], []]);
});

test('a letter it was never told of and closed at its user\'s word does not wake it once taken back', T, async t => {
  const w = await talkingWorld(t);
  await w.arrives('第一封');
  const id = await w.write('早就在等的', { hub: 'blue' });
  await w.turn('blue');
  assert.equal((await w.done(id, '--profile', 'blue')).code, 0);
  await w.turn('blue');
  const [round] = await w.settled();
  await takeBack(w, round!);
  await w.turn('blue');
  w.settleAll();
  await w.arrives('第二封');
  assert.equal(w.told(w.liaison()!).some(text => text.includes(id)), false);
});

test('a letter that came after it looked keeps it from closing the matter', T, async t => {
  const w = await talkingWorld(t);
  const id = await w.arrives('已经合并');
  await w.write('等等，还有一个问题', { reply: id });
  await refused(w.done(id, ...red), /又来了一封新信/);
  assert.equal((await w.unhandled()).length, 1);
});

test('a letter that comes while the mark is written opens the matter again', T, async t => {
  const w = await talkingWorld(t);
  const id = await w.arrives('已经合并');
  const { office } = w.services;
  const mark = office.markThere;
  office.markThere = async (...asked) => {
    office.markThere = mark;
    await w.write('等等，还有一个问题', { reply: id });
    await mark(...asked);
  };
  await refused(w.done(id, ...red), /又来了一封新信/);
  assert.deepEqual([(await w.unhandled()).length, await w.settled()], [1, []]);
});

test('what is taken back is the letter its user saw, and one the host could not bring back is still there to take back', T, async t => {
  const w = await talkingWorld(t);
  const first = await w.arrives('已经合并');
  await w.done(first, ...red);
  const [old] = await w.settled();
  const { office } = w.services;
  const mark = office.markThere;
  office.markThere = async () => {
    office.markThere = mark;
    throw new Error('offline');
  };
  await assert.rejects(takeBack(w, old!), /offline/);
  assert.deepEqual(await titles(w), [[], ['已经合并']]);

  const second = await w.write('也发版了', { reply: first });
  await w.turn();
  await w.reads(w.liaison()!, second);
  assert.equal((await w.done(second, ...red)).code, 0);
  await assert.rejects(takeBack(w, old!), /后来又有变化/);
  const [now] = await w.settled();
  assert.equal(now!.lastId, second);

  await w.write('再说一句，不用管', { reply: second });
  await w.hubs.red.line('m-two').client.setRoundDone(now!.id, true, `agent:${w.mate}`);
  await w.turn();
  await assert.rejects(takeBack(w, now!), /后来又有变化/);
  assert.deepEqual(await titles(w), [[], []]);
});

test('a letter a session has is not closed, and passing one the user took back is for the user', T, async t => {
  const w = await talkingWorld(t);
  const share = await w.session(w.app, '分享权限');
  const asked = await w.arrives('端口改了吗');
  const told = await w.arrives('已经合并');
  const passTold = [...red, 'msg', 'pass', told, '--to', `agent:${share}@localhost`];
  assert.equal((await w.pf(w.liaison()!, [...red, 'msg', 'pass', asked, '--to', `agent:${share}@localhost`])).code, 0);
  await refused(w.done(asked, ...red), /已经转给别的会话了/);

  assert.equal((await w.done(told, ...red)).code, 0);
  const [round] = await w.settled();
  const { id, profile, lastId } = round!;
  const giveTo = (to: string) => w.services.liaison.pass({ id, to, profile, lastId });
  await takeBack(w, round!);
  const away = await w.session(w.app, '起不来的');
  w.broken.add('claude');
  await assert.rejects(giveTo(away), /信没送到/);
  w.broken.clear();
  const waiting = (await w.list()).groups.pending!.rows;
  assert.deepEqual(waiting.map(({ title, undone }) => [title, undone]), [['已经合并', true]]);
  await refused(w.done(told, ...red), /用户撤销过/);
  await refused(w.pf(w.liaison()!, passTold), /用户撤销过/);
  await giveTo(share);
  assert.deepEqual(await titles(w), [[], []]);
});

test('one the user took back and passed to a busy session stays theirs until it is read there', T, async t => {
  const w = await talkingWorld(t);
  const told = await w.arrives('已经合并');
  assert.equal((await w.done(told, ...red)).code, 0);
  const [round] = await w.settled();
  const { id, profile, lastId } = round!;
  await takeBack(w, round!);
  await w.turn();
  const busyOne = async (name: string) => {
    const to = await w.session(w.app, name);
    await w.services.sessions.resume(owner, { id: to });
    await w.services.sessions.deliver(owner, { id: to, text: '先忙着' });
    return to;
  };

  const first = await busyOne('起不来的');
  await w.services.liaison.pass({ id, to: first, profile, lastId });
  await w.turn();
  assert.deepEqual(await titles(w), [[], []]);
  const { office } = w.services;
  const there = office.roundsThere;
  office.roundsThere = async () => [];
  assert.deepEqual(await w.settled(), []);
  office.roundsThere = there;
  w.broken.add('claude');
  await w.restart();
  w.connect();
  await w.turn();
  w.broken.clear();
  const [row] = (await w.list()).groups.pending!.rows;
  assert.deepEqual([row!.returned?.why, row!.undone], ['undelivered', true]);
  await w.services.sessions.resume(owner, { id: w.liaison()! });
  await refused(w.done(told, ...red), /用户撤销过/);

  const second = await busyOne('在忙的');
  await w.services.liaison.pass({ id, to: second, profile, lastId });
  w.latest(second).settle();
  await w.reads(second, '已经合并');
  await w.turn();
  await w.services.sessions.patch(owner, { id: second, archived: true });
  const [back] = (await w.list()).groups.pending!.rows;
  assert.deepEqual([back!.returned?.why, back!.undone], ['gone', undefined]);
});

test('the undo of a mark the user made does not touch a letter that came since', T, async t => {
  const w = await talkingWorld(t);
  const first = await w.arrives('已经合并');
  const [round] = (await w.list()).groups.pending!.rows;
  const mark = () => w.services.liaison.mark(round!.id, true, round!.profile, first);
  await mark();
  await takeBack(w, round!);
  await w.turn();
  assert.deepEqual(await titles(w), [['已经合并'], []]);
  await mark();
  await w.write('也发版了，不用管', { reply: first });
  await w.hubs.red.line('m-two').client.setRoundDone(round!.id, true, `agent:${w.mate}`);
  await w.turn();
  await assert.rejects(takeBack(w, round!), /后来又有变化/);
  assert.deepEqual(await titles(w), [[], []]);
});

test('only the liaison closes what nobody has, a letter of this host too', T, async t => {
  const w = await talkingWorld(t);
  const { sessions } = w.services;
  const from = await w.session(w.app, '写信的');
  const gone = await w.session(w.app, '走了的');
  for (const id of [from, gone]) sessions.store.update(sessions.store.sessions.get(id)!, { firstMessage: '在做' });
  await sessions.resume(owner, { id: from });
  const sent = await w.ask(from, gone, '说一声，做好了');
  assert.equal(sent.code, 0, sent.stderr);
  w.settleAll();
  await sessions.patch(owner, { id: gone, archived: true });
  await w.turn();
  const [row] = (await w.list()).groups.pending!.rows;

  const other = await w.session(w.other, '别的');
  await sessions.resume(owner, { id: other });
  assert.notEqual((await w.pf(other, ['msg', 'done', row!.lastId])).code, 0);
  assert.equal((await w.done(row!.lastId)).code, 0);
  assert.deepEqual([await w.unhandled(), (await w.settled()).length], [[], 1]);

  const phone = await serveRoute(t, signedIn(localPages(w.services as never), 'device'));
  const status = async (rest = '', body?: object) =>
    (await phone.raw(`/api/agent-rounds/${row!.id}${rest}`, body && { method: 'POST', body })).status;
  assert.equal(await status(), 200);
  assert.equal(await status('/pass', { session: other }), 403);
  assert.equal(await status('/done', { done: true }), 403);
  assert.equal(await status('/done', { done: false, lastId: row!.lastId }), 200);
  await w.turn();
  assert.equal((await w.unhandled()).length, 1);
  assert.equal(await status(), 200);

  const busy = await w.session(w.app, '在忙的');
  await sessions.resume(owner, { id: busy });
  await sessions.deliver(owner, { id: busy, text: '先忙着' });
  await w.services.liaison.pass({ id: row!.id, to: busy, lastId: row!.lastId });
  assert.deepEqual([await status(), await status('/done', { done: false })], [403, 403]);
  w.latest(busy).settle();
  await sessions.patch(owner, { id: busy, archived: true });
  await w.turn();
  assert.deepEqual([await status('/done', { done: true }), await status()], [200, 403]);
});
