import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { createMailbox, type MailAdmitResult, type MailboxPorts } from '@polyforge/messaging';

const scope = { hub: 'red', project: 'demo' };
const idA = '0faf1898-ea66-41bb-8a09-6fa48381bdee';
const idB = '1faf1898-ea66-41bb-8a09-6fa48381bdee';
const agentA = `agent:${idA}@localhost`;
const agentB = `agent:${idB}@localhost`;
const stepA = { kind: 'step' as const, address: agentA, dispatch: { step: 'review', round: 1, session: idA } };
const otherB = { kind: 'agent' as const, address: agentB };
const user = { kind: 'user' as const };

function fixture(t: TestContext) {
  const state = mkdtempSync(join(tmpdir(), 'mail-local-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const events: { topic: string; kind: string; data: unknown }[] = [];
  const calls: { address: string; id: string }[] = [];
  let admit: (input: { address: string; message: { id: string } }) => Promise<MailAdmitResult> | MailAdmitResult =
    () => ({ outcome: 'accepted' });
  let echoed = false;
  let validate: MailboxPorts['validateReply'];
  let delivery = 0;
  const start = () => createMailbox({
    state,
    bus: { publish(topic, kind, data) { events.push({ topic, kind, data }); }, snapshotOf() {} },
    projectOf: () => scope,
    async deliver() { delivery++; },
    admitMail(input) { calls.push({ address: input.address, id: input.message.id }); return admit(input); },
    echoed() { return echoed; },
    validateReply: input => validate?.(input),
  });
  return {
    state, events, calls, start, service: start(),
    set admit(fn: typeof admit) { admit = fn; },
    set echoed(value: boolean) { echoed = value; },
    set validate(fn: MailboxPorts['validateReply']) { validate = fn; },
    deliveries: () => delivery,
  };
}

const rows = (state: string, address: string) =>
  readFileSync(join(state, 'mailbox', encodeURIComponent(address) + '.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);

test('ordinary mail uses user:owner@localhost apart from the formal owner decision box and may omit a project', async t => {
  const { state, service } = fixture(t);
  const userBox = service.local(user);
  const agentBox = service.local(stepA);
  const sent = await userBox.send({ to: agentA, text: 'local hello' });
  assert.deepEqual({ state: sent.state, to: sent.to }, { state: 'pending', to: `session:${idA}` });
  const [inboxMessage] = await agentBox.inbox();
  assert.equal(inboxMessage?.to, `session:${idA}`);
  assert.equal(inboxMessage?.from, 'user:owner@localhost');
  assert.equal(inboxMessage?.hub, undefined);
  assert.equal(inboxMessage?.project, undefined);
  assert.equal(inboxMessage?.source, 'user');
  assert.equal(inboxMessage?.status, 'pending');
  assert.equal(rows(state, `session:${idA}`)[0]!.to, `session:${idA}`);
  await assert.rejects(userBox.send({ to: 'owner', text: 'wrong box' }), { code: 'CORE-400' });
  const formal = await service.for({ kind: 'butler' }, scope).send('butler:red/demo', 'owner', { text: 'confirm?' });
  assert.deepEqual((await userBox.inbox()).map(m => m.text), []);
  assert.deepEqual((await agentBox.inbox()).map(m => m.text), ['local hello']);
  assert.deepEqual((await service.for(user, scope).inbox('owner', { unread: true })).map(m => m.id), [formal.id]);
  const report = await agentBox.send({ to: 'user:owner@localhost', text: 'summary', scope, workItem: 'wi_1', step: 'review' });
  assert.equal(report.state, 'delivered');
  const [business] = (await userBox.inbox()).filter(m => m.id === report.id);
  assert.deepEqual([business?.hub, business?.project, business?.workItem, business?.step, business?.scope], ['red', 'demo', 'wi_1', 'review', scope]);
  assert.equal(rows(state, 'user:owner@localhost').length > 0, true);
});

test('pending, delivered and failed state lines stay separate from read acknowledgement', async t => {
  const f = fixture(t);
  let mode: MailAdmitResult = { outcome: 'deferred', reason: 'busy' };
  f.admit = () => mode;
  const userBox = f.service.local(user);
  const agentBox = f.service.local(stepA);
  const sent = await userBox.send({ to: agentA, text: 'work' });
  assert.equal(sent.state, 'pending');
  assert.equal((await userBox.status(sent.id)).state, 'pending');
  await agentBox.read(sent.id);
  assert.equal((await userBox.status(sent.id)).read, true);
  assert.equal((await userBox.status(sent.id)).state, 'pending');
  mode = { outcome: 'accepted' };
  await f.service.resume(idA);
  assert.equal(sent.state, 'pending');
  assert.equal((await userBox.status(sent.id)).state, 'pending');
  f.service.sessionRow(idA, { type: 'message_end', message: { role: 'user', requestId: sent.id } });
  assert.equal((await userBox.status(sent.id)).state, 'delivered');
  const lines = rows(f.state, `session:${idA}`);
  assert.deepEqual(lines.filter(row => typeof row.status === 'string' && typeof row.state === 'string').map(row => row.state), ['pending', 'delivered']);
  assert.deepEqual(lines.filter(row => typeof row.ack === 'string').map(row => row.ack), [sent.id]);
  await assert.rejects(f.service.local(otherB).status(sent.id), { code: 'AUTH-403' });
  assert.equal((await agentBox.status(sent.id)).state, 'delivered');
});

test('explicit failure stays failed, notifies the sender once and never recurses', async t => {
  const f = fixture(t);
  f.admit = () => ({ outcome: 'failed', reason: 'refused by policy' });
  const userBox = f.service.local(user);
  const failed = await userBox.send({ to: agentA, text: 'cannot' });
  assert.equal(failed.state, 'failed');
  const status = await userBox.status(failed.id);
  assert.equal(status.state, 'failed');
  assert.equal(status.reason, 'refused by policy');
  const before = f.calls.length;
  await f.service.resume(idA);
  await f.service.resume(idA);
  assert.equal(f.calls.length, before, 'an explicitly failed message is not retried');
  const notices = (await userBox.inbox()).filter(m => m.notice === true);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.id, `failure:${failed.id}`);
  assert.equal(notices[0]!.source, 'system');
  assert.equal(notices[0]!.status, 'delivered');
  const retry = await userBox.send({ to: agentA, text: 'cannot', inputId: failed.id });
  assert.equal(retry.state, 'failed');
  assert.equal(f.calls.length, before);
  const agentBox = f.service.local(stepA);
  f.validate = () => { throw new PfError('CORE-409', 'stale dispatch'); };
  await assert.rejects(agentBox.reply(failed.id, { text: 'not allowed' }), { code: 'CORE-409' });
  await assert.rejects(userBox.reply(notices[0]!.id, { text: 'reply notice' }), { code: 'CORE-409' });
});

test('stable input ids reuse a message while ordinary replies create distinct ids', async t => {
  const f = fixture(t);
  const userBox = f.service.local(user);
  const agentBox = f.service.local(stepA);
  const first = await userBox.send({ to: agentA, text: 'one', inputId: 'input-1' });
  assert.equal(first.state, 'pending');
  f.service.sessionRow(idA, { type: 'message_end', message: { role: 'user', requestId: first.id } });
  const duplicate = await userBox.send({ to: agentA, text: 'one', inputId: 'input-1' });
  assert.equal(duplicate.id, first.id);
  assert.equal(f.calls.length, 1);
  assert.equal(rows(f.state, `session:${idA}`).filter(row => row.id === first.id).length, 1);
  const original = (await agentBox.inbox())[0]!;
  const replyOne = await agentBox.reply(original.id, { text: 'answer one' });
  const replyTwo = await agentBox.reply(original.id, { text: 'answer two' });
  assert.notEqual(replyOne.id, replyTwo.id);
  assert.equal((await userBox.status(replyOne.id)).replyTo, original.id);
  const stableA = await agentBox.reply(original.id, { text: 'stable', inputId: 'reply-1' });
  const stableB = await agentBox.reply(original.id, { text: 'stable', inputId: 'reply-1' });
  assert.equal(stableA.id, stableB.id);
  assert.deepEqual((await userBox.inbox()).filter(m => m.hub === undefined).map(m => m.id), [replyOne.id, replyTwo.id, stableA.id]);
  await assert.rejects(agentBox.reply('missing-id', { text: 'x' }), { code: 'CORE-404' });
  await assert.rejects(f.service.local(otherB).reply(original.id, { text: 'x' }), { code: 'AUTH-403' });
  f.validate = () => { throw new PfError('CORE-409', 'source dispatch expired'); };
  await assert.rejects(agentBox.reply(original.id, { text: 'late' }), { code: 'CORE-409' });
  const formal = await f.service.for({ kind: 'butler' }, scope).send('butler:red/demo', 'owner', { text: 'confirm?' });
  await f.service.for(user, scope).ack('owner', formal.id, 'yes');
  await f.service.for(user, scope).ack('owner', formal.id, 'yes');
  assert.deepEqual((await f.service.for({ kind: 'butler' }, scope).inbox('butler:red/demo')).map(m => m.id), [`reply:${formal.id}`]);
});

test('restart recovers each crash stage, checking a valid echo before re-admitting a pending input', async t => {
  const f = fixture(t);
  f.admit = () => ({ outcome: 'deferred', reason: 'offline' });
  const sent = await f.service.local(user).send({ to: agentA, text: 'retry me' });
  assert.equal(sent.state, 'pending');
  let admits = 0;
  const restarted = createMailbox({
    state: f.state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => scope, async deliver() {},
    admitMail() { admits++; return { outcome: 'accepted' }; }, echoed: () => false,
  });
  await restarted.resume(idA);
  assert.equal(admits, 1);
  assert.equal((await restarted.local(user).status(sent.id)).state, 'pending');
  let checked = 0;
  const afterEcho = createMailbox({
    state: f.state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => scope, async deliver() {},
    admitMail() { admits++; return { outcome: 'accepted' }; }, echoed: () => { checked++; return true; },
  });
  await afterEcho.resume(idA);
  assert.equal(admits, 1, 'an input already echoed in history is not written again');
  assert.equal(checked > 0, true);
  assert.equal((await afterEcho.local(user).status(sent.id)).state, 'delivered');
});
