import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { failure } from '@polyforge/kernel';
import { butlerAddress, createMailbox, type Message } from '@polyforge/messaging';
import { admitTo } from './admit.ts';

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
  const start = () => {
    const service = createMailbox({ state,
      bus: {
        publish(topic, kind, data) { events.push({ topic, kind, data }); },
        snapshotOf(prefix, read) { sources.set(prefix, read); },
      },
      projectOf: id => id === 'other' ? other : scope,
      admitMail: admitTo(({ id, text, sendId }) => {
        if (offline.has(id)) throw failure(409, 'Session is not running.', { reason: 'session-stopped' });
        deliveries.push(`${id}:${text}`);
        service.sessionRow(id, userFrame(sendId));
      }),
    });
    return service;
  };
  const service = start();
  return { state, service, start, events, deliveries, sources, offline, owner: service.for(user, scope), agent: service.for(butler, scope) };
}

const run = { wi: 'one', lane: { project: 'demo' }, step: 'build', round: 2, status: 'needs_owner' };

const userFrame = (requestId: string) => ({ type: 'message_end', message: { role: 'user', requestId } });

test('所有者收件箱不用项目：每个项目的提问都在，可以只看没读的', async t => {
  const { service, agent } = fixture(t);
  const { id } = await agent.send(me, 'owner', { text: 'first' });
  await service.for(butler, other).send(peer, 'owner', { text: 'second' });
  const texts = (rows: Message[]) => rows.map(({ hub, text }) => [hub, text]);
  assert.deepEqual(texts(service.ownerInbox()), [['red', 'first'], ['blue', 'second']]);
  await service.for(user, scope).ack('owner', id);
  assert.deepEqual(texts(service.ownerInbox({ unread: true })), [['blue', 'second']]);
  assert.deepEqual(texts(service.ownerInbox({ since: id })), [['blue', 'second']]);
});

test('busy owner mail keeps its author and waits for the matching user echo, not admission', async t => {
  const { state } = fixture(t);
  const calls: string[] = [];
  const start = () => createMailbox({ state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => scope,
    admitMail: admitTo(({ sendId }) => { calls.push(sendId); return 'queued'; }),
  });
  const service = start();
  const live = { ...run, session: 'task', status: 'active' };
  const receipt = await service.answer(scope, live, 'same words', 'writer');
  assert.equal(receipt.disposition, 'queued');
  assert.equal(receipt.delivered, false);
  const { id } = receipt;
  const second = await service.answer(scope, live, 'same words', 'another');
  assert.deepEqual(calls, [id, second.id]);
  const rows = () => readFileSync(join(state, 'mailbox', 'session%3Atask.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
  assert.deepEqual({ ...rows()[0], dispatch: undefined, toDispatch: undefined },
    { id, at: receipt.at, hub: scope.hub, project: scope.project, scope, from: 'owner', to: 'session:task', by: 'writer',
      ref: { wi: live.wi, step: live.step }, text: 'same words', read: false, status: 'pending', source: 'user',
      workItem: live.wi, step: live.step, dispatch: undefined, toDispatch: undefined });
  assert.deepEqual(rows()[0]!.dispatch, { step: live.step, round: live.round, session: 'task' });
  service.sessionRow('other', userFrame(id));
  service.sessionRow('task', { ...userFrame(id), type: 'message_start' });
  service.sessionRow('task', { type: 'message_end', message: { role: 'assistant', requestId: id } });
  service.sessionRow('task', userFrame('unrelated'));
  const delivered = () => rows().filter(row => typeof row.state === 'string' && row.state === 'delivered').map(row => row.status);
  assert.equal(rows().filter(row => typeof row.from === 'string').length, 2);
  service.sessionRow('task', userFrame(second.id));
  service.sessionRow('task', userFrame(second.id));
  assert.deepEqual(delivered(), [second.id]);
  const restarted = start();
  assert.equal((await restarted.message(scope, id))?.read, false);
  assert.equal((await restarted.message(scope, second.id))?.by, 'another');
  await restarted.resume('task');
  assert.deepEqual(calls, [id, second.id, id]);
  restarted.sessionRow('task', userFrame(id));
  assert.deepEqual(delivered().sort(), [id, second.id].sort());
});

test('only open questions for this ticket appear; an acknowledged reply remains readable by id after restart', async t => {
  const { agent, service, start } = fixture(t);
  const ref = { wi: run.wi, step: 'build' };
  const question = await agent.send(me, 'owner', { text: 'Confirm?', ref });
  await agent.send(me, 'owner', { text: 'Different ticket', ref: { wi: 'two' } });
  await service.for(butler, other).send(peer, 'owner', { text: 'Different hub', ref });
  assert.deepEqual((await service.questions(scope, run.wi)).map(m => m.id), [question.id]);
  const { id } = await service.answer(scope, run, '  literal answer\n', 'author');
  assert.deepEqual(await service.questions(scope, run.wi), []);
  assert.equal((await service.questions(other, run.wi)).length, 1);
  await agent.ack(me, id);
  const restarted = start();
  const reply = await restarted.message(scope, id);
  assert.equal(reply?.text, '  literal answer\n');
  assert.deepEqual(reply?.ref, ref);
  assert.equal(reply?.read, true);
  assert.equal(reply?.by, 'author');
  assert.equal(await restarted.message(other, id), undefined);
  assert.equal(await restarted.message({ ...scope, project: 'different' }, id), undefined);
  assert.equal(await restarted.message(scope, 'missing'), undefined);
  assert.equal((await restarted.message(scope, question.id))?.read, true);
});

test('owner answers reach the current session verbatim, or stay pending for resume with a butler wake', async t => {
  const { service, start, offline, deliveries, events } = fixture(t);
  const live = { ...run, status: 'active', session: 'task' };
  await assert.rejects(service.answer(scope, live, ' '));
  await assert.rejects(service.answer(other, { ...live, lane: { project: 'different' } }, 'wrong'));
  await assert.rejects(service.answer(scope, { ...run, status: 'done' }, 'late'));
  const ack = await service.answer(scope, live, 'literal\n ');
  assert.equal(ack.delivered, true);
  assert.equal(ack.spawn_n, 2);
  assert.deepEqual(deliveries, ['task:literal\n ']);
  offline.add('task');
  const pending = await service.answer(scope, live, 'retry');
  assert.equal(pending.delivered, false);
  assert.equal(pending.disposition, 'resume');
  assert.equal((await start().message(scope, pending.id))?.text, 'retry');
  assert.equal(events.filter(e => e.kind === 'msg.to.butler').length, 0);
  offline.clear();
  await start().resume('task');
  assert.deepEqual(deliveries, ['task:literal\n ', 'task:retry']);
  const free = await service.answer(scope, run, 'unprompted');
  assert.equal((await start().message(scope, free.id))?.to, me);
});

test('a partial last append cannot swallow the next owner card', async t => {
  const { state, agent, start } = fixture(t);
  await agent.send(me, 'owner', { text: 'before' });
  appendFileSync(join(state, 'mailbox', 'owner.jsonl'), '{"text":"partial');
  await start().for(butler, scope).send(me, 'owner', { text: 'after' });
  const messages = await start().for(user, scope).inbox('owner');
  assert.deepEqual(messages.map(m => m.text), ['before', 'after']);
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

test('offline mail stays pending for its instance and resumes in order without a butler diversion', async t => {
  const { owner, offline, start, deliveries, events } = fixture(t);
  offline.add('other');
  await owner.send('owner', 'session:other', { text: 'one' });
  await owner.send('owner', 'session:other', { text: 'two' });
  assert.equal(events.some(e => e.kind === 'msg.to.butler'), false);
  assert.deepEqual(deliveries, []);
  offline.clear();
  const service = start();
  await service.resume('other');
  await service.resume('other');
  assert.deepEqual(deliveries, ['other:one', 'other:two']);
  const pending = await service.for(user, other).inbox('session:other', { unread: true });
  assert.equal(pending.length, 2);
  assert.equal(pending.every(m => m.status === 'delivered'), true);
});

test('a step asks its ticket butler with a durable question and no access to other inboxes', async t => {
  const { service, start, events, sources } = fixture(t);
  assert.equal(butlerAddress(scope), me);
  const sender = service.for(step, scope);
  const body = { text: 'Which?', ref: { wi: 'demo#1', step: 'build' } };
  const { id } = await sender.send('session:task', me, body);
  const unread = await start().for(butler, scope).inbox(me, { unread: true });
  assert.equal(unread.length, 1);
  assert.equal(unread[0]!.id, id);
  assert.deepEqual(unread[0]!.ref, body.ref);
  assert.deepEqual(events.map(e => e.kind), ['msg.received']);
  assert.deepEqual((events[0]!.data as Message).id, id);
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
  await Promise.all([owner.ack('owner', first.id, 'yes'), owner.ack('owner', first.id, 'yes')]);
  await owner.ack('owner', first.id, 'yes');
  assert.deepEqual(ids(await start().for(user, scope).inbox('owner', { unread: true })), [second.id]);
  const replies = await agent.inbox(me);
  assert.deepEqual(replies.map(({ from, text, ref }) => ({ from, text, ref })), [{ from: 'owner', text: 'yes', ref }]);
  assert.deepEqual(events.filter(e => e.kind === 'msg.received' && (e.data as Message).text === 'yes').map(e => (e.data as Message).id), [`reply:${first.id}`]);
  await agent.ack(me, replies[0]!.id);
  assert.deepEqual(await agent.inbox(me, { unread: true }), []);
});

test('butler may address its own sessions and other butlers but cannot read their mail', async t => {
  const { service, agent, deliveries } = fixture(t);
  const body = { text: 'check' };
  await agent.send(me, 'session:task', body);
  assert.deepEqual(deliveries, ['task:check']);
  await agent.send(me, peer, { ...body, ref: { wi: run.wi } });
  assert.equal((await service.for(butler, other).inbox(peer)).length, 1);
  await assert.rejects(agent.send(me, 'session:other', body), { code: 'AUTH-403' });
  await assert.rejects(agent.inbox(peer), { code: 'AUTH-403' });
  await assert.rejects(agent.inbox('owner'), { code: 'AUTH-403' });
});

test('only the reason code of a failed admission keeps a letter waiting, never its words', async t => {
  const { state } = fixture(t);
  for (const [error, expected] of [
    [failure(409, 'busy', { reason: 'turn-busy' }), 'pending'], [failure(409, 'busy', { reason: 'session-stopped' }), 'pending'],
    [new Error('session-busy: Session is not running.'), 'failed'], [failure(409, 'turn-busy', { reason: 'not-running' }), 'failed'],
  ] as const) {
    const service = createMailbox({ state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => scope, admitMail() { throw error; } });
    assert.equal((await service.local(user).send({ to: 'session:task', text: 'hello' })).state, expected, error.message);
  }
});
