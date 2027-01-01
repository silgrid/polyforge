import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { readLetter } from '@polyforge/contract';
import { createMailbox, deliveryText, type MailAdmitResult, type MailboxPorts } from '@polyforge/messaging';

const scope = { hub: 'red', project: 'demo' };
const idA = '0faf1898-ea66-41bb-8a09-6fa48381bdee';
const idB = '1faf1898-ea66-41bb-8a09-6fa48381bdee';
const agentA = `agent:${idA}@localhost`;
const agentB = `agent:${idB}@localhost`;
const stepA = { kind: 'step' as const, address: agentA, dispatch: { step: 'review', round: 1, session: idA } };
const otherB = { kind: 'agent' as const, address: agentB };
const user = { kind: 'user' as const };

function fixture(t: TestContext, extra: Partial<MailboxPorts> = {}) {
  const state = mkdtempSync(join(tmpdir(), 'mail-local-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const events: { topic: string; kind: string; data: unknown }[] = [];
  const calls: { address: string; id: string }[] = [];
  let admit: (input: { address: string; message: { id: string } }) => Promise<MailAdmitResult> | MailAdmitResult =
    () => ({ outcome: 'accepted' });
  let echoed = false;
  let validate: MailboxPorts['validateReply'];
  const start = () => createMailbox({
    state,
    bus: { publish(topic, kind, data) { events.push({ topic, kind, data }); }, snapshotOf() {} },
    projectOf: () => scope,
    admitMail(input) { calls.push({ address: input.address, id: input.message.id }); return admit(input); },
    echoed() { return echoed; },
    validateReply: input => validate?.(input),
    ...extra,
  });
  return {
    state, events, calls, start, service: start(),
    set admit(fn: typeof admit) { admit = fn; },
    set echoed(value: boolean) { echoed = value; },
    set validate(fn: MailboxPorts['validateReply']) { validate = fn; },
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
  assert.equal(await service.ownerMessage(scope, sent.id), undefined);
  assert.deepEqual((await userBox.inbox()).map(m => m.text), []);
  assert.deepEqual((await agentBox.inbox()).map(m => m.text), ['local hello']);
  assert.deepEqual((await service.for(user, scope).inbox('owner', { unread: true })).map(m => m.id), [formal.id]);
  const report = await agentBox.send({ to: 'user:owner@localhost', text: 'summary', scope, workItem: 'wi_1', step: 'review' });
  assert.equal(report.state, 'delivered');
  const [business] = (await userBox.inbox()).filter(m => m.id === report.id);
  assert.deepEqual([business?.hub, business?.project, business?.workItem, business?.step, business?.scope], ['red', 'demo', 'wi_1', 'review', scope]);
  assert.equal(rows(state, 'user:owner@localhost').length > 0, true);
});

test('the owner replying to a task letter forwarded from an archived session gets an ordinary id', async t => {
  const f = fixture(t, {
    agent: id => id === idA ? { name: 'parent' } : id === idB ? { name: 'worker', startedBy: idA } : undefined,
  });
  f.admit = input => input.address === `session:${idB}`
    ? { outcome: 'failed', reason: 'session-archived' }
    : { outcome: 'accepted' };
  const parent = f.service.local({ kind: 'agent', address: agentA });
  await parent.send({ to: agentB, text: '看改动' });
  const owner = f.service.local(user);
  const [task] = await owner.inbox();
  assert.equal(task?.task, 'own');
  const reply = await owner.reply(task!.id, { text: '我来回' });
  assert.doesNotMatch(reply.id, /^result:/);
  assert.equal((await parent.inbox()).some(message => message.id === reply.id), true);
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
  await assert.rejects(f.service.for(user, scope).ack('owner', formal.id, 'different'), { code: 'CORE-409' });
});

test('restart recovers each crash stage, checking a valid echo before re-admitting a pending input', async t => {
  const f = fixture(t);
  f.admit = () => ({ outcome: 'deferred', reason: 'offline' });
  const sent = await f.service.local(user).send({ to: agentA, text: 'retry me' });
  assert.equal(sent.state, 'pending');
  let admits = 0;
  const restarted = createMailbox({
    state: f.state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => scope,
    admitMail() { admits++; return { outcome: 'accepted' }; }, echoed: () => false,
  });
  await restarted.resume(idA);
  assert.equal(admits, 1);
  assert.equal((await restarted.local(user).status(sent.id)).state, 'pending');
  let checked = 0;
  const afterEcho = createMailbox({
    state: f.state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => scope,
    admitMail() { admits++; return { outcome: 'accepted' }; }, echoed: () => { checked++; return true; },
  });
  await afterEcho.resume(idA);
  assert.equal(admits, 1, 'an input already echoed in history is not written again');
  assert.equal(checked > 0, true);
  assert.equal((await afterEcho.local(user).status(sent.id)).state, 'delivered');
});


test('a held dispatch keeps ordinary mail until release, lets a formal answer through first and claims one input at a boundary', async t => {
  const seen: string[] = [];
  const dispatch = { step: 'work', round: 1, session: idA };
  let admit: MailboxPorts['admitMail'] = ({ message }) => { seen.push(message.text);
    return message.from === 'owner' ? { outcome: 'accepted' } : { outcome: 'deferred', reason: 'busy', wait: false }; };
  const f = fixture(t, {
    dispatchOf: id => id === idA ? dispatch : undefined,
    admitMail: input => admit!(input),
  });
  await f.service.hold(idA);
  const userBox = f.service.local(user);
  const first = await userBox.send({ to: agentA, text: 'ordinary one' });
  assert.equal(first.state, 'pending');
  const formal = await f.service.answer(scope, { wi: 'wi_1', lane: { project: 'demo' }, step: 'work', round: 1, status: 'active', session: idA }, 'formal first', 'owner');
  assert.deepEqual(seen, ['formal first']);
  assert.equal(formal.delivered, false);
  assert.equal((await f.service.local(stepA).inbox({ unread: true })).some(m => m.id === formal.id), true);
  const second = await userBox.send({ to: agentA, text: 'ordinary two' });
  assert.equal(seen.length, 1);
  f.service.sessionRow(idA, { type: 'message_end', message: { role: 'user', requestId: formal.id } });
  await f.service.resume(idA);
  assert.deepEqual(seen, ['formal first', 'ordinary one', 'ordinary two']);
  assert.equal((await userBox.status(second.id)).state, 'pending');
  f.service.sessionRow(idA, { type: 'message_end', message: { role: 'user', requestId: second.id } });
  assert.equal((await userBox.status(second.id)).state, 'delivered');
  const picked = await f.service.takeForDispatch(idA, dispatch);
  assert.equal(picked?.id, first.id);
  assert.equal(await f.service.takeForDispatch(idA, { ...dispatch, round: 2 }), undefined);
  f.service.sessionRow(idA, { type: 'message_end', message: { role: 'user', requestId: first.id } });
  const third = await userBox.send({ to: agentA, text: 'ordinary three' });
  await f.service.expireDispatch(idA, 'dispatch-ended', dispatch);
  assert.equal((await userBox.status(third.id)).state, 'failed');
  const notices = (await userBox.inbox()).filter(m => m.notice === true);
  assert.equal(notices.length, 1);
});

test('whether letters wait for an address is read from that address\'s letters alone', async t => {
  const f = fixture(t, { admitMail: () => ({ outcome: 'deferred', reason: 'busy', wait: false }) });
  const { id } = await f.service.local(user).send({ to: agentA, text: 'waits' });
  mkdirSync(join(f.state, 'mailbox', `${encodeURIComponent(`session:${idB}`)}.jsonl`), { recursive: true });
  assert.equal(f.service.awaits(`session:${idA}`), true);
  f.service.sessionRow(idA, { type: 'message_end', message: { role: 'user', requestId: id } });
  assert.equal(f.service.awaits(`session:${idA}`), false);
});

test('unread butler mail keeps ids, consumes after persisting, and reruns without double delivery', async t => {
  const recorded: string[] = [];
  const f = fixture(t, {
    recordFormal: ({ message }) => { recorded.push(message.id); },
    admitMail: () => ({ outcome: 'accepted' }),
  });
  const butlerBox = f.service.for({ kind: 'butler' }, scope);
  const stepBox = f.service.for({ kind: 'step', session: idA }, scope);
  const direct = await f.service.local(user).send({ to: agentA, text: 'already resolved' });
  const ref = { wi: 'wi_1' };
  const ordinary = await stepBox.send(`session:${idA}`, 'butler:red/demo', { text: 'unresolved request', ref });
  const otherGen = await f.service.local(stepA).send({ to: 'butler:red/demo', text: 'from another generation', generation: 1, ref });
  const question = await butlerBox.send('butler:red/demo', 'owner', { text: 'confirm?', ref });
  await f.service.for(user, scope).ack('owner', question.id, 'yes');
  const replyId = `reply:${question.id}`;
  assert.deepEqual((await butlerBox.inbox('butler:red/demo', { unread: true })).map(m => m.id), [ordinary.id, otherGen.id, replyId]);
  await f.service.migrate(scope, { session: idB, generation: 2 }, 'wi_1');
  assert.deepEqual(recorded, [replyId]);
  assert.deepEqual(f.service.pending(['butler:red/demo']), [], 'the copy left behind no longer counts as undelivered');
  const moved = rows(f.state, `session:${idB}`);
  assert.deepEqual(moved.filter(row => typeof row.id === 'string').map(row => row.id).sort(), [ordinary.id, otherGen.id].sort());
  assert.equal((await butlerBox.inbox('butler:red/demo', { unread: true })).length, 0);
  assert.equal(rows(f.state, `session:${idA}`).some(row => row.id === direct.id), true);
  await f.service.migrate(scope, { session: idB, generation: 2 }, 'wi_1');
  assert.equal(rows(f.state, `session:${idB}`).filter(row => row.id === ordinary.id).length, 1);
  assert.deepEqual(recorded, [replyId]);
  f.service.sessionRow(idB, { type: 'message_end', message: { role: 'user', requestId: ordinary.id } });
  assert.equal((await f.service.local(stepA).status(ordinary.id)).state, 'delivered');
  const migratedReply = await f.service.local({ kind: 'butler', address: `session:${idB}`, generation: 2 }).reply(ordinary.id, { text: 'yes' });
  assert.equal(migratedReply.to, `session:${idA}`);
});


test('a logical butler address resolves to its ready bound session before delivery', async t => {
  const f = fixture(t, {
    resolveButler: scope => scope.project === 'demo' ? `session:${idB}` : undefined,
    admitMail: () => ({ outcome: 'accepted' }),
  });
  const sent = await f.service.local(stepA).send({ to: 'butler:red/demo', text: 'ask', workItem: 'wi_1' });
  assert.equal(sent.state, 'pending');
  assert.equal(rows(f.state, `session:${idB}`).some(row => row.id === sent.id && row.from === `session:${idA}`), true);
});


test('accepted mail stays claimed until echo, missing butlers stay pending and recovery retries pending once', async t => {
  const dispatch = { step: 'review', round: 1, session: idA };
  const f = fixture(t, { dispatchOf: id => id === idA ? dispatch : undefined });
  f.admit = () => ({ outcome: 'accepted', queued: true });
  const stepBox = f.service.local(stepA);
  const sent = await stepBox.send({ to: agentA, text: 'held' });
  assert.equal(sent.state, 'pending');
  const admitted = f.calls.length;
  await f.service.recover();
  assert.equal(f.calls.length, admitted, 'accepted mail awaiting echo is not re-admitted by same-process recovery');
  assert.equal(await f.service.takeForDispatch(idA, dispatch), undefined);
  f.service.sessionRow(idA, { type: 'message_end', message: { role: 'user', requestId: sent.id } });
  assert.equal((await stepBox.status(sent.id)).state, 'delivered');
  const missing = await f.service.local(user).send({ to: 'butler:red/missing', text: 'wait', ref: { wi: 'wi_1' } });
  assert.equal(missing.state, 'pending');
  let attempts = 0;
  const g = fixture(t, { admitMail: () => { attempts++; return { outcome: 'deferred', reason: 'busy', wait: false }; } });
  const pending = await g.service.local(user).send({ to: agentA, text: 'retry' });
  assert.equal(pending.state, 'pending');
  await g.service.local(stepA).read(pending.id);
  const reboot = g.start();
  await reboot.recover();
  assert.equal(attempts, 2);
  await reboot.recover();
  assert.equal(attempts, 3);
});

test('a recovery held up at one address still delivers the letters of the others, each address in order', async t => {
  const f = fixture(t);
  f.admit = () => ({ outcome: 'deferred', reason: 'connections-starting', wait: false });
  const ids: string[] = [];
  for (const [to, text] of [[agentA, 'slow 1'], [agentA, 'slow 2'], [agentB, 'other']] as const) ids.push((await f.service.local(user).send({ to, text })).id);
  const reboot = f.start();
  f.calls.length = 0;
  const gate = Promise.withResolvers<void>();
  f.admit = async ({ message }) => { if (message.id === ids[0]) await gate.promise; return { outcome: 'accepted' }; };
  const recovering = reboot.recover();
  await t.waitFor(() => assert.deepEqual(f.calls.map(call => call.id), [ids[0], ids[2]]), { timeout: 20_000 });
  gate.resolve();
  await recovering;
  assert.deepEqual(f.calls.map(call => call.id), [ids[0], ids[2], ids[1]]);
});

test('failure notice recovery is idempotent across failed, marker-only and notice-written crashes', async t => {
  const sessionBox = join('mailbox', encodeURIComponent(`session:${idA}`) + '.jsonl');
  const mailboxWith = (state: string, published: string[], crash: 'status' | 'notice' | null, notify?: () => void) =>
    createMailbox({
      state, bus: { publish(_topic, kind, data) {
        const isNotice = kind === 'msg.received' && (data as { notice?: boolean } | undefined)?.notice === true;
        if (isNotice) published.push(String((data as { id?: string }).id));
        if ((crash === 'status' && kind === 'msg.status' && (data as { state?: string }).state === 'failed') ||
            (crash === 'notice' && isNotice)) throw new Error('crash injected');
      }, snapshotOf() {} },
      projectOf: () => scope, admitMail: () => ({ outcome: 'failed', reason: 'refused' }),
      ...(notify ? { notifyFailure: () => notify() } : {}),
    });
  const noticesIn = async (service: ReturnType<typeof createMailbox>) =>
    (await service.local(user).inbox()).filter(row => row.notice === true);
  for (const stage of ['failed', 'marker', 'notice'] as const) {
    const state = mkdtempSync(join(tmpdir(), `mail-failure-${stage}-`));
    t.after(() => rmSync(state, { recursive: true, force: true }));
    const published: string[] = [];
    let notifications = 0;
    const notify = () => { notifications++; };
    const crashed = mailboxWith(state, published, stage === 'notice' ? 'notice' : 'status', notify);
    const messageId = `crash-${stage}`;
    await assert.rejects(crashed.local(user).send({ to: agentA, text: 'fails', inputId: messageId }), /crash injected/);
    if (stage === 'marker') appendFileSync(join(state, sessionBox), JSON.stringify({ failureNotice: messageId }) + '\n');
    const recovered = mailboxWith(state, published, null, notify);
    await recovered.recover();
    await recovered.recover();
    assert.deepEqual((await noticesIn(recovered)).map(row => row.id), [`failure:${messageId}`]);
    assert.equal(published.filter(id => id === `failure:${messageId}`).length, 1);
    assert.equal(notifications, stage === 'notice' ? 0 : 1);
    assert.equal((await recovered.local(stepA).status(messageId)).state, 'failed');
    const restarted = mailboxWith(state, published, null, notify);
    await restarted.recover();
    assert.deepEqual((await noticesIn(restarted)).map(row => row.id), [`failure:${messageId}`]);
    assert.equal(published.filter(id => id === `failure:${messageId}`).length, 1);
    assert.equal(notifications, stage === 'notice' ? 0 : 1);
  }
});

test('formal answers to a closing Step stay with execution without an ordinary failure notice', async t => {
  const recorded: { id: string; reason: string }[] = [];
  const f = fixture(t, { formalUndelivered: ({ message, reason }) => { recorded.push({ id: message.id, reason }); } });
  f.admit = () => ({ outcome: 'accepted', queued: true });
  const answer = await f.service.answer(scope, { wi: 'wi_1', lane: { project: 'demo' }, step: 'work', round: 1,
    status: 'active', session: idA }, 'formal', 'owner');
  await f.service.expireDispatch(idA, 'dispatch-ended', { step: 'work', round: 1, session: idA });
  assert.deepEqual(recorded, [{ id: answer.id, reason: 'dispatch-ended' }]);
  assert.equal((await f.service.local(user).inbox()).some(m => m.notice), false);
  const reboot = f.start();
  await reboot.recover();
  assert.equal((await reboot.local(user).inbox()).some(m => m.notice), false);
  assert.deepEqual(recorded, [{ id: answer.id, reason: 'dispatch-ended' }]);
});

test('formalUndelivered returning false keeps a formal answer pending without recording a failure', async t => {
  for (const mode of ['sync', 'async'] as const) {
    const recorded: { id: string; reason: string }[] = [];
    const f = fixture(t, {
      formalUndelivered: ({ message, reason }) => {
        recorded.push({ id: message.id, reason });
        return mode === 'async' ? Promise.resolve(false) : false;
      },
    });
    f.admit = () => ({ outcome: 'failed', reason: 'offline' });
    const dispatch = { step: 'work', round: 1, session: idA };
    const run = { wi: 'wi_1', lane: { project: 'demo' }, step: 'work', round: 1, status: 'active', session: idA };
    const answer = await f.service.answer(scope, run, 'formal', 'owner');
    assert.equal(answer.disposition, 'resume');
    assert.equal((await f.service.local(stepA).status(answer.id)).state, 'pending');
    assert.deepEqual(recorded, [{ id: answer.id, reason: 'offline' }]);
    await f.service.expireDispatch(idA, 'dispatch-ended', dispatch);
    await f.service.expireDispatch(idA, 'dispatch-ended', dispatch);
    assert.deepEqual(recorded.map(r => r.reason), ['offline', 'dispatch-ended', 'dispatch-ended']);
    assert.equal((await f.service.local(stepA).status(answer.id)).state, 'pending');
    assert.equal(rows(f.state, `session:${idA}`).filter(row => row.state === 'failed').length, 0);
    assert.equal((await f.service.local(user).inbox()).some(m => m.notice === true), false);
  }
});

test('formalUndelivered throwing leaves the formal answer pending for a later failure record', async t => {
  const recorded: string[] = [];
  let mode: 'throw' | 'record' = 'throw';
  const f = fixture(t, {
    formalUndelivered: ({ reason }) => {
      recorded.push(reason);
      if (mode === 'throw') throw new Error('execution lookup failed');
    },
  });
  f.admit = () => ({ outcome: 'accepted', queued: true });
  const dispatch = { step: 'work', round: 1, session: idA };
  const answer = await f.service.answer(scope, { wi: 'wi_1', lane: { project: 'demo' }, step: 'work', round: 1,
    status: 'active', session: idA }, 'formal', 'owner');
  await assert.rejects(f.service.expireDispatch(idA, 'dispatch-ended', dispatch), /execution lookup failed/);
  assert.equal((await f.service.local(stepA).status(answer.id)).state, 'pending');
  assert.equal(rows(f.state, `session:${idA}`).filter(row => row.state === 'failed').length, 0);
  assert.equal((await f.service.local(user).inbox()).some(m => m.notice === true), false);
  mode = 'record';
  await f.service.expireDispatch(idA, 'dispatch-ended', dispatch);
  await f.service.expireDispatch(idA, 'dispatch-ended', dispatch);
  assert.deepEqual(recorded, ['dispatch-ended', 'dispatch-ended']);
  assert.equal((await f.service.local(stepA).status(answer.id)).state, 'failed');
  assert.equal(rows(f.state, `session:${idA}`).filter(row => row.state === 'failed').length, 1);
});

test('replies keep the original dispatch, and an address at AIHub is no mailbox here', async t => {
  const dispatch = { step: 'review', round: 1, session: idA };
  const f = fixture(t, { dispatchOf: id => id === idA ? dispatch : undefined });
  const from = await f.service.local(user).send({ to: agentA, text: 'one' });
  dispatch.round = 2;
  const second = await f.service.local(user).send({ to: agentA, text: 'two' });
  await assert.rejects(f.service.local(user).reply(from.id, { text: 'old' }), { code: 'CORE-409' });
  assert.equal((await f.service.local(stepA).inbox()).some(m => m.id === from.id), true);
  assert.equal((await f.service.local(stepA).status(second.id)).state, 'pending');
  for (const [to, code] of [[`agent:${idB}@aihub`, 'CORE-409'], ['user:usr_1@aihub', 'CORE-409'], ['butler:wi_1@aihub', 'CORE-409'],
    [`agent:${idB}@m-remote`, 'CORE-400'], [`session:${idB}@m-local`, 'CORE-400']] as const) {
    await assert.rejects(f.service.local(user).send({ to, text: 'no' }), { code });
  }
});



test('a letter from another host that finally fails leaves the owner one durable notice, across a restart', async t => {
  const state = mkdtempSync(join(tmpdir(), 'mail-aihub-notice-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const bus = { publish() {}, snapshotOf() {} };
  const first = createMailbox({ state, bus, projectOf: () => scope,
    admitMail: () => ({ outcome: 'deferred', reason: 'offline', wait: false }) });
  assert.equal(first.accept({ id: 'msg_peer', from: `agent:${idB}@aihub`, to: `session:${idA}`, text: 'hello', at: new Date().toISOString(),
    source: 'agent', aihub: 'red' }), true);
  const after = createMailbox({ state, bus, projectOf: () => scope,
    admitMail: () => ({ outcome: 'failed', reason: 'refused by policy' }) });
  await after.recover();
  const notices = (await after.local(user).inbox()).filter(row => row.notice === true);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.id, 'failure:msg_peer');
  assert.match(notices[0]?.text ?? '', /没能送进会话/);
  await after.recover();
  assert.equal((await after.local(user).inbox()).filter(row => row.notice === true).length, 1);
  const restarted = createMailbox({ state, bus, projectOf: () => scope, admitMail: () => ({ outcome: 'deferred' }) });
  await restarted.recover();
  assert.equal((await restarted.local(user).inbox()).filter(row => row.notice === true).length, 1);
});


test('migrate skips a consumed formal answer without routing or notifying', async t => {
  const calls: string[] = [];
  const f = fixture(t, {
    formalState: () => 'consumed',
    recordFormal: () => { calls.push('record'); },
  });
  await f.service.for(user, scope).send('owner', 'butler:red/demo', { text: 'old answer', ref: { wi: 'wi_1' } });
  await f.service.migrate(scope, { session: idB, generation: 2 }, 'wi_1');
  assert.deepEqual(calls, []);
  const old = (await f.service.for({ kind: 'butler' }, scope).inbox('butler:red/demo')).find(row => row.text === 'old answer');
  assert.equal(old?.read, true);
  assert.equal((await f.service.local({ kind: 'butler', address: `session:${idB}` }).inbox()).some(row => row.text === 'old answer'), false);
});

test('old Step mail freezes its source dispatch for same-round replies and rejects a later round', async t => {
  const dispatch = { step: 'review', round: 1, session: idA };
  const f = fixture(t, {
    dispatchOf: id => id === idA ? dispatch : undefined,
    resolveButler: () => `session:${idB}`,
  });
  const sent = await f.service.for({ kind: 'step', session: idA }, scope).send(`session:${idA}`, 'butler:red/demo',
    { text: 'ask', ref: { wi: 'wi_1' } });
  assert.equal((await f.service.message(scope, sent.id))?.dispatch?.round, 1);
  const butler = f.service.local({ kind: 'butler', address: `session:${idB}` });
  const reply = await butler.reply(sent.id, { text: 'answer' });
  assert.equal(reply.to, `session:${idA}`);
  dispatch.round = 2;
  await assert.rejects(butler.reply(sent.id, { text: 'late' }), { code: 'CORE-409' });
});

test('a ticket butler reads and acknowledges only its own ticket mail in the logical mailbox', async t => {
  const f = fixture(t);
  const from = 'butler:red/demo';
  await f.service.local({ kind: 'user' }).send({ to: from, text: 'q-a', ref: { wi: 'wi_a' }, scope });
  await f.service.local({ kind: 'user' }).send({ to: from, text: 'q-b', ref: { wi: 'wi_b' }, scope });
  await f.service.local({ kind: 'user' }).send({ to: from, text: 'own', ref: { wi: 'wi_a' }, scope });
  await f.service.local({ kind: 'user' }).send({ to: from, text: 'foreign', ref: { wi: 'wi_b' }, scope });
  const ticketA = f.service.for({ kind: 'butler', wi: 'wi_a' }, scope);
  assert.deepEqual((await ticketA.inbox(from)).map(message => message.text).sort(), ['own', 'q-a']);
  const foreign = (await f.service.for({ kind: 'butler' }, scope).inbox(from)).find(message => message.text === 'foreign')!;
  await assert.rejects(ticketA.ack(from, foreign.id), { code: 'AUTH-403' });
  const own = (await ticketA.inbox(from)).find(message => message.text === 'own')!;
  await ticketA.ack(from, own.id);
  assert.equal((await ticketA.inbox(from)).find(message => message.id === own.id)?.read, true);
});

test('a letter to butler goes to the butler of the running ticket it names, else to the owner; the owner himself is refused', async t => {
  const box = 'butler:red/demo', human = 'user:owner@localhost';
  const butlerA = '2faf1898-ea66-41bb-8a09-6fa48381bdee', butlerB = '3faf1898-ea66-41bb-8a09-6fa48381bdee';
  const up = new Map([['wi_a', butlerA], ['wi_b', butlerB]]);
  const f = fixture(t, {
    ticketOpen: (_scope, wi) => ['wi_a', 'wi_b', 'wi_wait'].includes(wi),
    resolveButler: (_scope, wi) => up.has(wi) ? `session:${up.get(wi)!}` : undefined,
    butlerTicket: id => [...up].find(([, session]) => session === id)?.[0],
  });
  const step = f.service.for({ kind: 'step', session: idA }, scope);
  const fromStep = async (wi?: string) => {
    const { id } = await step.send(`session:${idA}`, box, { text: 'q', ...(wi && { ref: { wi } }) });
    return (await f.service.message(scope, id))!;
  };
  const mine = f.service.local({ kind: 'butler', address: `session:${butlerA}` });
  const agent = f.service.local(otherB);
  const owner = f.service.local(user);

  assert.equal((await fromStep('wi_a')).to, `session:${butlerA}`);
  const waiting = await fromStep('wi_wait');
  assert.deepEqual([waiting.to, waiting.status], [box, 'pending']);
  assert.equal((await mine.send({ to: box, text: 'q', ref: { wi: 'wi_b' }, workItem: 'wi_a' })).to, `session:${butlerB}`, 'another ticket is not its own');
  assert.equal((await owner.send({ to: box, text: 'q', ref: { wi: 'wi_a' } })).to, `session:${butlerA}`);

  for (const wi of [undefined, 'wi_ended']) {
    const { to, status } = await fromStep(wi);
    assert.deepEqual([to, status], [human, 'delivered'], `a step naming ${wi}`);
    assert.equal((await agent.send({ to: box, text: 'q', ...(wi && { ref: { wi } }) })).to, human, `a session naming ${wi}`);
  }
  const report = await mine.send({ to: box, text: 'report', workItem: 'wi_a' });
  assert.deepEqual([report.to, report.state], [human, 'delivered']);
  assert.equal((await owner.reply(report.id, { text: 'thanks' })).to, `session:${butlerA}`);
  f.admit = () => ({ outcome: 'failed', reason: 'refused' });
  const boxA = f.service.for({ kind: 'butler', wi: 'wi_a' }, scope);
  const failed = await boxA.send(box, `session:${idA}`, { text: 'x', ref: { wi: 'wi_a' } });
  assert.ok((await boxA.inbox(box)).some(message => message.id === `failure:${failed.id}`), 'its butler reads why a letter failed');
  f.admit = () => ({ outcome: 'accepted' });
  const bound = await f.service.for({ kind: 'butler', wi: 'wi_a' }, scope).send(box, box, { text: 'bound', ref: { wi: 'wi_a' } });
  assert.equal((await f.service.message(scope, bound.id))?.to, human);

  const kept = (await owner.inbox()).length;
  await assert.rejects(owner.send({ to: box, text: 'q', ref: { wi: 'wi_ended' } }), { detail: '这张工单没有在运行，请用「开聊」' });
  await assert.rejects(owner.send({ to: box, text: 'q' }), { detail: '没写是哪张工单，请在会话里问' });
  assert.equal((await owner.inbox()).length, kept, 'a refused letter is kept nowhere');

  const newcomer = '4faf1898-ea66-41bb-8a09-6fa48381bdee';
  await f.service.migrate(scope, { session: newcomer, generation: 1 }, 'wi_wait');
  assert.equal(rows(f.state, `session:${newcomer}`)[0]?.id, waiting.id, 'the letter that waited reaches the butler once it is up');
});

test('all undelivered mail of a replaced ticket butler session follows its ticket once, waiting while no butler is up', async t => {
  const newId = '2faf1898-ea66-41bb-8a09-6fa48381bdee';
  let up = false;
  const f = fixture(t, { resolveButler: () => up ? `session:${newId}` : undefined, butlerTicket: id => id === idA || id === newId ? 'wi_a' : undefined,
    dispatchOf: id => id === newId ? { session: newId, generation: 4 } : undefined });
  const report = await f.service.local({ kind: 'butler', address: `session:${idA}`, generation: 3 }).send({ to: 'butler:red/demo', text: 'report', workItem: 'wi_a', scope });
  f.admit = () => ({ outcome: 'deferred', reason: 'offline', wait: false });
  const seed = f.service.local(user);
  for (const [text, wi] of [['own', 'wi_a'], ['about another', 'wi_b'], ['unnamed', undefined]] as const) {
    await seed.send({ to: `session:${idA}`, text, ...(wi ? { ref: { wi } } : {}), scope });
  }
  const texts = (address: string) => rows(f.state, address).filter(row => typeof row.text === 'string').map(row => row.text);
  await f.service.migrateSession(scope, idA, 'wi_a');
  assert.deepEqual(texts('butler:red/demo'), ['own', 'about another', 'unnamed']);
  assert.deepEqual(f.service.pending([`session:${idA}`]), []);
  up = true;
  await f.service.migrate(scope, { session: newId, generation: 4 }, 'wi_a');
  await f.service.migrateSession(scope, idA, 'wi_a');
  assert.deepEqual(texts(`session:${newId}`), ['own', 'about another', 'unnamed']);
  assert.equal(rows(f.state, `session:${newId}`)[0]?.toGeneration, 4);
  const reply = await seed.reply(report.id, { text: 'thanks' });
  assert.equal(reply.to, `session:${newId}`, 'a reply to the replaced session finds the present one');
  assert.equal(rows(f.state, `session:${newId}`).find(row => row.id === reply.id)?.toGeneration, 4);
  up = false;
  assert.equal((await seed.reply(report.id, { text: 'later' })).to, 'butler:red/demo');
});

test('a butler that comes up takes only the letters of its own ticket', async t => {
  const f = fixture(t);
  const from = 'butler:red/demo';
  for (const wi of ['wi_a', 'wi_b']) await f.service.local(user).send({ to: from, text: wi, ref: { wi }, scope });
  await f.service.migrate(scope, { session: idA, generation: 1 }, 'wi_a');
  assert.deepEqual(rows(f.state, `session:${idA}`).filter(row => typeof row.text === 'string').map(row => row.text), ['wi_a']);
  assert.deepEqual((await f.service.for({ kind: 'butler' }, scope).inbox(from, { unread: true })).map(row => row.text), ['wi_b']);
});

function ownerBox(t: TestContext) {
  const f = fixture(t);
  copyFileSync(join(import.meta.dirname, 'testdata', 'owner-box.jsonl'),
    join(f.state, 'mailbox', encodeURIComponent('user:owner@localhost') + '.jsonl'));
  return f;
}

test('a withdrawn reminder leaves the box for good and keeps its place for a cursor', async t => {
  const f = ownerBox(t);
  const service = f.start();
  const ids = async (from = service, query = {}) => (await from.local(user).inbox(query)).map(m => m.id);
  const reminders = service.notices('ready-wait:');
  assert.equal(reminders.length, 11);
  assert.equal((await ids()).length, 13);
  const [first, second, third] = reminders;
  service.retract(second!.id);
  service.retract(second!.id);
  assert.equal(rows(f.state, 'user:owner@localhost').filter(row => row.retract === second!.id).length, 1);
  for (const box of [service, f.start()]) {
    assert.equal(box.notices('ready-wait:').length, 10);
    assert.ok(!(await ids(box)).includes(second!.id));
    assert.ok(!(await ids(box, { unread: true })).includes(second!.id));
    assert.equal((await ids(box, { since: second!.id }))[0], third!.id);
    assert.equal((await ids(box, { since: second!.id })).length, 11);
  }
  assert.equal((await service.local(user).inbox()).find(m => m.id === first!.id)?.read, true);
  await service.local(user).read(second!.id);
});

test('a delivered letter carries its id, sender and source in its first line; the owner\'s formal words go as written', () => {
  const letter = { id: 'm-1', to: `session:${idB}`, at: '2026-12-24T10:00:00.000Z', read: false, text: '补一条测试' } as const;
  assert.equal(deliveryText({ ...letter, from: `session:${idA}`, source: 'step' }),
    `[local message id=m-1 from=session:${idA} source=step]\n补一条测试\n\nReply with id m-1 (pf msg reply m-1 --text <text>).`);
  assert.deepEqual(readLetter(deliveryText({ ...letter, from: `session:${idA}`, source: 'step' })),
    { id: 'm-1', from: `session:${idA}`, source: 'step', text: '补一条测试' });
  assert.equal(deliveryText({ ...letter, from: 'owner', source: 'user' }), '补一条测试');
});

test('halting a session while a letter is in flight keeps queued letters intact and delivers a failed task conclusion once', async t => {
  const failedTasks: { id: string; reason: string }[] = [];
  const delivered: string[] = [];
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<MailAdmitResult>();
  let mode: 'block' | 'go-on' | 'sync-fail' = 'block';
  let inFlight = false;
  const f = fixture(t, {
    agent: id => id === idB ? { name: 'worker', startedBy: idA } : undefined,
    taskFailed: async ({ message, reason }) => {
      failedTasks.push({ id: message.id, reason });
    },
  });
  f.admit = ({ message }) => {
    if (mode === 'block') {
      inFlight = true;
      entered.resolve();
      return gate.promise;
    }
    if (mode === 'sync-fail') {
      return { outcome: 'failed', reason: 'refused' };
    }
    if (message.id === firstId) {
      delivered.push(message.id);
      f.service.sessionRow(idB, { type: 'message_end', message: { role: 'user', requestId: message.id } });
      return { outcome: 'accepted' };
    }
    return { outcome: 'failed', reason: 'refused' };
  };

  const stepBox = f.service.local(stepA);
  const firstPromise = stepBox.send({ to: agentB, text: 'in flight task' });
  await Promise.race([entered.promise, firstPromise]);
  assert.equal(inFlight, true);
  const secondPromise = stepBox.send({ to: agentB, text: 'queued task' });
  const staying = await f.service.halt(idB, async () => {
    gate.resolve({ outcome: 'failed', reason: 'aborted' });
  });
  const first = await firstPromise;
  const second = await secondPromise;
  const firstId = first.id;

  assert.equal(staying, 2);
  assert.equal(first.state, 'pending');
  assert.equal(second.state, 'pending');
  assert.deepEqual(failedTasks, []);
  assert.equal((await stepBox.inbox()).filter(row => row.notice === true).length, 0);

  const callsBeforeFlush = f.calls.length;
  await f.service.flush(`session:${idB}`);
  assert.equal(f.calls.length, callsBeforeFlush);

  mode = 'go-on';
  await f.service.goOn(idB);
  assert.deepEqual(delivered, [first.id]);
  assert.equal((await stepBox.status(first.id)).state, 'delivered');
  assert.equal((await stepBox.status(second.id)).state, 'failed');
  assert.deepEqual(failedTasks, [{ id: second.id, reason: 'refused' }]);
  assert.deepEqual(
    (await stepBox.inbox()).filter(row => row.notice === true).map(row => row.id),
    [`failure:${second.id}`],
  );

  await f.service.flush(`session:${idB}`);
  await f.service.recover();
  assert.deepEqual(delivered, [first.id]);
  assert.deepEqual(failedTasks, [{ id: second.id, reason: 'refused' }]);
  assert.deepEqual(
    (await stepBox.inbox()).filter(row => row.notice === true).map(row => row.id),
    [`failure:${second.id}`],
  );

  mode = 'sync-fail';
  const immediate = await stepBox.send({ to: agentB, text: 'direct failure' });
  assert.equal(immediate.state, 'failed');
  assert.deepEqual(failedTasks, [{ id: second.id, reason: 'refused' }]);
});

test('taking a dispatch letter during handover neither leaves it in the old box nor duplicates delivery or failure', async t => {
  const idC = '2faf1898-ea66-41bb-8a09-6fa48381bdee';
  const heirs = new Map<string, string>();
  const failedTasks: { id: string; reason: string }[] = [];
  const dispatch = { step: 'work', round: 1, session: idB };
  const f = fixture(t, {
    heir: id => heirs.get(id) ?? id,
    agent: id => id === idB || id === idC ? { name: 'worker', startedBy: idA } : undefined,
    taskFailed: async ({ message, reason }) => {
      failedTasks.push({ id: message.id, reason });
    },
  });
  f.admit = () => ({ outcome: 'deferred', reason: 'busy', wait: false });

  const stepBox = f.service.local(stepA);
  const first = await stepBox.send({ to: agentB, text: 'one', toDispatch: dispatch });
  const second = await stepBox.send({ to: agentB, text: 'two', toDispatch: dispatch });
  assert.equal(first.state, 'pending');
  assert.equal(second.state, 'pending');

  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<MailAdmitResult>();
  const admittedOnNew: string[] = [];
  f.admit = ({ address, message }) => {
    if (address === `session:${idC}` && message.id === first.id) {
      admittedOnNew.push(message.id);
      entered.resolve();
      return gate.promise;
    }
    return { outcome: 'deferred', reason: 'busy', wait: false };
  };

  heirs.set(idB, idC);
  const handed = f.service.flush(`session:${idB}`);
  await Promise.race([entered.promise, handed]);
  assert.deepEqual(admittedOnNew, [first.id]);
  const taking = f.service.takeForDispatch(idB, dispatch);
  gate.resolve({ outcome: 'accepted', queued: true });
  const [, picked] = await Promise.all([handed, taking]);

  assert.deepEqual(f.service.pending([`session:${idB}`]), []);
  assert.equal(picked?.id, second.id);
  assert.deepEqual(admittedOnNew, [first.id]);
  assert.equal(await f.service.takeForDispatch(idC, dispatch), undefined);

  const callsBeforeFlush = f.calls.length;
  await f.service.flush(`session:${idC}`);
  assert.equal(f.calls.length, callsBeforeFlush);

  f.service.sessionRow(idC, { type: 'message_end', message: { role: 'user', requestId: first.id } });
  assert.equal((await stepBox.status(first.id)).state, 'delivered');

  await f.service.expireDispatch(idC, 'dispatch-ended', dispatch);
  assert.equal((await stepBox.status(second.id)).state, 'failed');
  assert.deepEqual(failedTasks, [{ id: second.id, reason: 'dispatch-ended' }]);
  assert.deepEqual(
    (await stepBox.inbox()).filter(row => row.notice === true).map(row => row.id),
    [`failure:${second.id}`],
  );

  await f.service.expireDispatch(idC, 'dispatch-ended', dispatch);
  await f.service.recover();
  assert.deepEqual(failedTasks, [{ id: second.id, reason: 'dispatch-ended' }]);
  assert.deepEqual(
    (await stepBox.inbox()).filter(row => row.notice === true).map(row => row.id),
    [`failure:${second.id}`],
  );

  const idD = '3faf1898-ea66-41bb-8a09-6fa48381bdee';
  const idE = '4faf1898-ea66-41bb-8a09-6fa48381bdee';
  const dispatchD = { step: 'work', round: 2, session: idD };
  const preAdmitted: string[] = [];
  const g = fixture(t, {
    heir: id => heirs.get(id) ?? id,
    admitMail: ({ address, message }) => {
      if (address === `session:${idE}`) {
        preAdmitted.push(message.id);
        g.service.sessionRow(idE, { type: 'message_end', message: { role: 'user', requestId: message.id } });
        return { outcome: 'accepted' };
      }
      return { outcome: 'deferred', reason: 'busy', wait: false };
    },
  });
  const sender = g.service.local(user);
  const claimedFirst = await sender.send({ to: `session:${idD}`, text: 'already taken', toDispatch: dispatchD });
  const unpickedSecond = await sender.send({ to: `session:${idD}`, text: 'moves on handover', toDispatch: dispatchD });
  const taken = await g.service.takeForDispatch(idD, dispatchD);
  assert.equal(taken?.id, claimedFirst.id);

  heirs.set(idD, idE);
  await g.service.flush(`session:${idD}`);
  assert.deepEqual(g.service.pending([`session:${idD}`]), []);
  assert.deepEqual(preAdmitted, [unpickedSecond.id]);
});
