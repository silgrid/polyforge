import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createMailbox, type MailAdmitResult } from '@polyforge/messaging';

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
