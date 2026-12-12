import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { butlerAddress, createMailbox, type Message } from '@polyforge/messaging';

const scope = { hub: 'red', project: 'demo' };
const other = { hub: 'blue', project: 'demo' };
const me = 'butler:red/demo';
const peer = 'butler:blue/demo';
const user = { kind: 'user' } as const;
const butler = { kind: 'butler' } as const;
const step = { kind: 'step', session: 'task' } as const;

function fixture(t: TestContext) {
  const state = mkdtempSync(join(tmpdir(), 'mailbox-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const events: { topic: string; kind: string; data: unknown }[] = [];
  const deliveries: string[] = [];
  const sources = new Map<string, (topic: string) => Promise<unknown>>();
  const offline = new Set<string>();
  const start = () => createMailbox({ state,
    bus: {
      publish(topic, kind, data) { events.push({ topic, kind, data }); },
      snapshotOf(prefix, read) { sources.set(prefix, read); },
    },
    projectOf: id => id === 'other' ? other : scope,
    async deliver({ id, text }) {
      if (offline.has(id)) throw new Error('Session is not running.');
      deliveries.push(`${id}:${text}`);
    },
  });
  const service = start();
  return { state, service, start, events, deliveries, sources, offline, owner: service.for(user, scope), agent: service.for(butler, scope) };
}

test('a partial last append cannot swallow the next owner card', async t => {
  const { state, agent, start } = fixture(t);
  await agent.send(me, 'owner', { text: 'before' });
  appendFileSync(join(state, 'mailbox', 'owner.jsonl'), '{"text":"partial');
  await start().for(butler, scope).send(me, 'owner', { text: 'after' });
  const messages = await start().for(user, scope).inbox('owner');
  assert.deepEqual(messages.map(m => m.text), ['before', 'after']);
});

test('concurrent confirmation retries only wake a butler once', async t => {
  const { owner, agent, events } = fixture(t);
  const { id } = await agent.send(me, 'owner', { text: 'ready?' });
  await Promise.all([owner.ack('owner', id, 'yes'), owner.ack('owner', id, 'yes')]);
  assert.equal(events.filter(e => e.kind === 'msg.to.butler').length, 1);
});

test('a failed reply remains pending; an empty body or invalid address creates no mail', async t => {
  const { owner, agent } = fixture(t);
  const { id } = await agent.send(me, 'owner', { text: 'ready?' });
  await assert.rejects(owner.ack('owner', id, '  '), { code: 'CORE-400' });
  assert.equal((await owner.inbox('owner', { unread: true })).length, 1);
  await assert.rejects(owner.send('owner', 'session:', { text: 'oops' }), { code: 'CORE-400' });
  await assert.rejects(owner.send('owner', me, { text: '\u0000' }), { code: 'CORE-400' });
  assert.deepEqual(await agent.inbox(me), []);
});

test('offline mail wakes the session project and precedes resumed work in order', async t => {
  const { owner, offline, start, deliveries, events } = fixture(t);
  offline.add('other');
  await owner.send('owner', 'session:other', { text: 'one' });
  await owner.send('owner', 'session:other', { text: 'two' });
  assert.deepEqual(events.filter(e => e.kind === 'msg.to.butler').map(e => e.topic), [`mailbox/${peer}`, `mailbox/${peer}`]);
  assert.deepEqual(deliveries, []);
  offline.clear();
  const service = start();
  await service.resume('other');
  await service.resume('other');
  assert.deepEqual(deliveries, ['other:one', 'other:two']);
  assert.deepEqual(await service.for(user, other).inbox('session:other', { unread: true }), []);
});

test('a step wakes its project butler with a durable question and no access to other inboxes', async t => {
  const { service, start, events, sources } = fixture(t);
  assert.equal(butlerAddress(scope), me);
  const sender = service.for(step, scope);
  const body = { text: 'Which?', ref: { wi: 'demo#1', step: 'build' } };
  const { id } = await sender.send('session:task', me, body);
  const unread = await start().for(butler, scope).inbox(me, { unread: true });
  assert.equal(unread.length, 1);
  assert.equal(unread[0]!.id, id);
  assert.deepEqual(unread[0]!.ref, body.ref);
  assert.deepEqual(events, [{ topic: `mailbox/${me}`, kind: 'msg.to.butler', data: unread[0] }]);
  assert.deepEqual(await sources.get('mailbox')!(`mailbox/${me}`), unread);
  for (const to of [peer, 'owner', 'session:task'] as const) {
    await assert.rejects(sender.send('session:task', to, body), { code: 'AUTH-403' });
  }
  await assert.rejects(sender.send('owner', me, body), { code: 'AUTH-403' });
  await assert.rejects(sender.inbox(me), { code: 'AUTH-403' });
  await assert.rejects(sender.ack(me, id), { code: 'AUTH-403' });
});

test('pending owner cards support a cursor, one reply and durable acknowledgement', async t => {
  const { agent, owner, start, events } = fixture(t);
  const ref = { wi: 'demo#2' };
  const options = [{ id: 'yes', label: 'Yes', recommended: true }];
  const first = await agent.send(me, 'owner', { text: 'Ready?', ref, options });
  const second = await agent.send(me, 'owner', { text: 'Again?' });
  const ids = (rows: Message[]) => rows.map(m => m.id);
  assert.deepEqual(ids(await owner.inbox('owner', { since: first.id })), [second.id]);
  assert.deepEqual((await owner.inbox('owner'))[0]!.options, options);
  await owner.ack('owner', first.id, 'yes');
  await owner.ack('owner', first.id, 'yes');
  assert.deepEqual(ids(await start().for(user, scope).inbox('owner', { unread: true })), [second.id]);
  const replies = await agent.inbox(me);
  assert.deepEqual(replies.map(({ from, text, ref }) => ({ from, text, ref })), [{ from: 'owner', text: 'yes', ref }]);
  assert.equal(events.filter(e => e.kind === 'msg.to.butler').length, 1);
  await agent.ack(me, replies[0]!.id);
  assert.deepEqual(await agent.inbox(me, { unread: true }), []);
});

test('butler may address its own sessions and other butlers but cannot read their mail', async t => {
  const { service, agent, deliveries } = fixture(t);
  const body = { text: 'check' };
  await agent.send(me, 'session:task', body);
  assert.deepEqual(deliveries, ['task:check']);
  await agent.send(me, peer, body);
  assert.equal((await service.for(butler, other).inbox(peer)).length, 1);
  await assert.rejects(agent.send(me, 'session:other', body), { code: 'AUTH-403' });
  await assert.rejects(agent.inbox(peer), { code: 'AUTH-403' });
  await assert.rejects(agent.inbox('owner'), { code: 'AUTH-403' });
});
