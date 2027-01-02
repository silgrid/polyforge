import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createMailbox, type MailAdmitResult } from '@polyforge/messaging';
import { createAgentIndex } from '@polyforge/messaging/host';

const [reader, other] = ['0', '1'].map(n => `${n}faf1898-ea66-41bb-8a09-6fa48381bdee`) as [string, string];
const user = { kind: 'user' as const };

function box(t: TestContext) {
  const state = mkdtempSync(join(tmpdir(), 'mail-close-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const on = { admit: (): Promise<MailAdmitResult> | MailAdmitResult => ({ outcome: 'accepted' }) };
  const mailbox = createMailbox({ state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => undefined, admitMail: () => on.admit() });
  return { on, mailbox };
}

test('a mailbox that closes waits for the letter on its way and starts no other', async t => {
  const { on, mailbox } = box(t);
  const way = Promise.withResolvers<MailAdmitResult>();
  on.admit = () => way.promise;
  const first = mailbox.local(user).send({ to: `session:${reader}`, text: '在路上' });
  await new Promise(setImmediate);
  let closed = false;
  const closing = mailbox.close().then(() => { closed = true; });
  on.admit = () => assert.fail('a letter went out after the close');
  const late = await mailbox.local(user).send({ to: `session:${other}`, text: '晚到的' });
  assert.deepEqual([late.state, closed], ['pending', false]);
  assert.equal(await mailbox.takeForDispatch(other, {}), undefined);
  way.resolve({ outcome: 'accepted' });
  await Promise.all([first, closing]);
  assert.equal(closed, true);
});

test('a mailbox that closes does not wait past its limit', async t => {
  const { on, mailbox } = box(t);
  on.admit = () => new Promise(() => {});
  void mailbox.local(user).send({ to: `session:${reader}`, text: '没有回音' });
  await new Promise(setImmediate);
  await mailbox.close(20);
  assert.equal(mailbox.pending().length, 1);
});

test('a letter marked done before its named reader is archived stays done in the owner box', async t => {
  const state = mkdtempSync(join(tmpdir(), 'mail-close-done-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const sessions = new Map([[other, { name: '发信会话', archived: false }], [reader, { name: '收信会话', archived: false }]]);
  const start = (publish: (topic: string, kind: string, data: unknown) => void = () => {}) => createMailbox({
    state,
    bus: { publish, snapshotOf() {} },
    projectOf: () => undefined,
    agent(id) {
      const row = sessions.get(id);
      return row && { name: row.name, ...(row.archived && { gone: true }) };
    },
    admitMail({ address }) {
      const row = sessions.get(address.slice('session:'.length));
      if (row?.archived) return { outcome: 'failed', reason: 'session-archived' };
      return { outcome: 'deferred', reason: 'busy', wait: false };
    },
  });
  const seenOnReceive: Record<string, string | undefined> = {};
  let mailbox!: ReturnType<typeof createMailbox>;
  mailbox = start((topic, kind, data) => {
    if (topic !== 'mailbox/user:owner@localhost' || kind !== 'msg.received') return;
    const { id } = data as { id: string };
    seenOnReceive[id] = mailbox.rounds().find(round => round.id === id)?.state;
  });
  const sender = mailbox.local({ kind: 'agent', address: `session:${other}` });
  const owner = mailbox.local(user);
  const markedBySender = await sender.send({ to: `session:${reader}`, text: '发信方标了办完了' });
  const markedByUser = await sender.send({ to: `session:${reader}`, text: '用户标了办完了' });
  const control = await sender.send({ to: `session:${reader}`, text: '没标过的对照信' });
  assert.deepEqual([markedBySender.state, markedByUser.state, control.state], ['pending', 'pending', 'pending']);
  await sender.done(markedBySender.id);
  await owner.done(markedByUser.id);
  sessions.get(reader)!.archived = true;
  await mailbox.flush(`session:${reader}`);
  assert.deepEqual(seenOnReceive, {
    [markedBySender.id]: 'done',
    [markedByUser.id]: 'done',
    [control.id]: 'pending',
  });
  const returned = await owner.inbox();
  assert.deepEqual(returned.map(message => message.id).sort(), [markedBySender.id, markedByUser.id, control.id].sort());
  for (const message of returned) {
    assert.deepEqual(message.was, { address: `session:${reader}`, name: '收信会话' });
    assert.equal(message.status, 'delivered');
  }
  const states = (from: ReturnType<typeof start>) =>
    Object.fromEntries(from.rounds().map(round => [round.id, round.state]));
  assert.deepEqual(states(mailbox), {
    [markedBySender.id]: 'done',
    [markedByUser.id]: 'done',
    [control.id]: 'pending',
  });
  assert.deepEqual(states(start()), states(mailbox));
  const index = createAgentIndex({
    mailbox,
    office: { roundsThere: async () => [], roundThere: async () => { throw new Error('unused'); }, markThere: async () => {} },
    drafts: { list: () => [], messages: () => undefined },
    progress: { standing: () => ({}) },
    session: id => sessions.get(id),
    ticket: () => undefined,
  });
  const groups = (await index.list({ pending: 9, away: 9, local: 9, done: 9 }, true)).groups;
  assert.deepEqual(groups.pending!.rows.map(row => row.id), [control.id]);
  assert.deepEqual(groups.done!.rows.map(row => row.id).sort(), [markedBySender.id, markedByUser.id].sort());
});

test('a letter whose delivery fails once the mailbox closes waits for the next start', async t => {
  const { on, mailbox } = box(t);
  const way = Promise.withResolvers<MailAdmitResult>();
  on.admit = () => way.promise;
  const sent = mailbox.local(user).send({ to: `session:${reader}`, text: '没有确认' });
  await new Promise(setImmediate);
  const closing = mailbox.close();
  way.resolve({ outcome: 'failed', reason: 'refused' });
  await closing;
  assert.equal((await sent).state, 'pending');
  assert.equal(mailbox.pending().length, 1);
});
