// carries: apps/station/src/faces/local.ts packages/messaging/src/liaison.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentIndex } from '@polyforge/contract';
import { owner } from '../../src/services.ts';
import { localPages } from '../../src/faces/local.ts';
import { serveRoute } from '../data-routes.ts';
import { liaisonWorld } from '../engine/liaison-world.ts';
import { signedIn } from './accounts-page.ts';

const post = (body: object) => ({ method: 'POST', body });

test('a paired phone reads a letter of this host that nobody has, marks it done and takes that back; the rest of this host\'s letters stay closed to it', { timeout: 30_000 }, async t => {
  const w = await liaisonWorld(t), { services } = w;
  const [writer, lost, busy] = [await w.session(w.app, '部署'), await w.session(w.app, '走了的'), await w.session(w.app, '在忙的')] as const;
  const send = (to: string, text: string) => services.mailbox.local({ kind: 'agent', address: `session:${writer}` }).send({ to: `session:${to}`, text });
  const unread = await send(lost, '端口改了吗'), taken = await send(busy, '日志在哪');
  await w.reads(lost, '端口改了吗');
  await services.sessions.patch(owner, { id: lost, archived: true });
  await w.turn();
  const phone = await serveRoute(t, signedIn(localPages(services as never), 'device'));
  const rows = async () => ((await phone.raw('/api/agent-rounds?pending=20')).body as AgentIndex).groups.pending!.rows.map(({ title, id }) => [title, id]);
  const status = async (id: string, rest = '', options = {}) => (await phone.raw(`/api/agent-rounds/${id}${rest}`, options)).status;
  assert.deepEqual(await rows(), [['端口改了吗', unread.id]]);
  assert.deepEqual([await status(unread.id), await status(taken.id), await status(taken.id, '/done', post({ done: true })), await status(taken.id, '/pass', post({ session: busy }))], [200, 403, 403, 403]);
  assert.equal(await status(unread.id, '/done', post({ done: true })), 200);
  assert.deepEqual([await rows(), await status(unread.id)], [[], 403]);
  assert.equal(await status(unread.id, '/done', post({ done: false })), 200);
  assert.deepEqual((await rows()).length, 1);
  assert.equal(await status(unread.id, '/done', post({ done: false })), 200);
  assert.deepEqual([await status(unread.id, '/done', post({ done: true, lastId: 'msg_older' })), await status(unread.id, '/pass', post({ session: busy, lastId: 'msg_older' }))], [409, 409]);
  assert.equal(await status(unread.id, '/pass', post({ session: busy, note: '你看过日志', lastId: unread.id })), 200);
  assert.deepEqual(await rows(), []);
  await w.reads(busy, '附言：\n| 你看过日志');
  assert.deepEqual([await status(unread.id, '/pass', post({ session: 7 })), await status(unread.id, '/pass', post({ session: busy, lastId: 7 }))], [400, 400]);
});

test('a letter over AIHub is passed from the page to a session made a moment ago', { timeout: 30_000 }, async t => {
  const w = await liaisonWorld(t), page = await serveRoute(t, signedIn(localPages(w.services as never), 'user'));
  await w.turn();
  await w.write('谁在管测试环境');
  await w.turn();
  const { groups } = (await page.raw('/api/agent-rounds?pending=20')).body as AgentIndex, [row] = groups.pending!.rows;
  const { sessionId } = await w.services.sessions.ensure(owner, { cwd: w.side, harness: 'claude' });
  const passed = await page.raw(`/api/agent-rounds/${row!.id}/pass?profile=red`, post({ session: sessionId }));
  assert.equal(passed.status, 200, JSON.stringify(passed.body));
  await w.reads(sessionId, '谁在管测试环境');
  const refused = await page.raw(`/api/agent-rounds/conv_none/pass?profile=red`, post({ session: sessionId }));
  assert.deepEqual([refused.status, /没有找到/.test(JSON.stringify(refused.body))], [404, true]);
});

test('a paired phone moves no letter of this host that a session has, and takes back only what it marked done in the list', { timeout: 30_000 }, async t => {
  const w = await liaisonWorld(t), { services } = w;
  const [writer, lost, first, second] = [await w.session(w.app, '部署'), await w.session(w.app, '走了的'), await w.session(w.app, '甲'), await w.session(w.app, '乙')] as const;
  const mine = services.mailbox.local({ kind: 'agent', address: `session:${writer}` }), send = (to: string, text: string) => mine.send({ to: `session:${to}`, text });
  const unread = await send(lost, '端口改了吗'), old = await send(lost, '日志在哪');
  await w.reads(lost, '端口改了吗');
  await w.reads(lost, '日志在哪');
  await mine.done(old.id, true);
  await services.sessions.patch(owner, { id: lost, archived: true });
  await w.turn();
  const phone = await serveRoute(t, signedIn(localPages(services as never), 'device'));
  const status = async (id: string, rest = '', options = {}) => (await phone.raw(`/api/agent-rounds/${id}${rest}`, options)).status;
  assert.equal(await status(unread.id, '/pass', post({ session: first })), 200);
  for (const rest of ['', '?profile=']) assert.notEqual(await status(unread.id, `/pass${rest}`, post({ session: second })), 200, rest);
  assert.equal(services.mailbox.lettersIn(`session:${second}`).length, 0);
  assert.deepEqual([await status(old.id, '?profile='), await status(old.id, '/done', post({ done: false })), await status(old.id)], [400, 403, 403]);
});
