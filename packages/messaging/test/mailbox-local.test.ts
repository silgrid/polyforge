import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

function fixture(t: TestContext, extra: Partial<MailboxPorts> = {}) {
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
    ...extra,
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

test('legacy unread butler mail keeps ids, consumes after persisting, and reruns without double delivery', async t => {
  const formal: string[] = [];
  const f = fixture(t, {
    formal: ({ message }) => {
      formal.push(message.id);
      return { address: `session:${idB}`, message: { from: 'owner', source: 'user', hub: scope.hub, project: scope.project, scope } };
    },
    admitMail: () => ({ outcome: 'accepted' }),
  });
  const butlerBox = f.service.for({ kind: 'butler' }, scope);
  const stepBox = f.service.for({ kind: 'step', session: idA }, scope);
  const direct = await f.service.local(user).send({ to: agentA, text: 'already resolved' });
  const ordinary = await stepBox.send(`session:${idA}`, 'butler:red/demo', { text: 'unresolved request' });
  const oldGen = await f.service.local(stepA).send({ to: 'butler:red/demo', text: 'old generation', generation: 1 });
  const question = await butlerBox.send('butler:red/demo', 'owner', { text: 'confirm?' });
  await f.service.for(user, scope).ack('owner', question.id, 'yes');
  const replyId = `reply:${question.id}`;
  await f.service.migrate(scope);
  assert.deepEqual(formal, [replyId]);
  assert.deepEqual((await butlerBox.inbox('butler:red/demo', { unread: true })).map(m => m.id), [ordinary.id, oldGen.id]);
  await f.service.migrate(scope, { session: idB, generation: 2 });
  const moved = rows(f.state, `session:${idB}`);
  assert.deepEqual(moved.filter(row => row.id === replyId || row.id === ordinary.id).map(row => row.id).sort(), [ordinary.id, replyId].sort());
  assert.equal(moved.some(row => row.id === direct.id || row.id === oldGen.id), false);
  assert.equal((await butlerBox.inbox('butler:red/demo', { unread: true })).length, 0);
  assert.equal(rows(f.state, `session:${idA}`).some(row => row.id === direct.id), true);
  const notices = rows(f.state, `session:${idA}`).filter(row => row.id === `failure:${oldGen.id}`);
  assert.equal(notices.length, 1);
  await f.service.migrate(scope, { session: idB, generation: 2 });
  assert.equal(rows(f.state, `session:${idB}`).filter(row => row.id === ordinary.id).length, 1);
  assert.equal(rows(f.state, `session:${idB}`).filter(row => row.id === replyId).length, 1);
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
  const sent = await f.service.local(stepA).send({ to: 'butler:red/demo', text: 'ask' });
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
  const missing = await f.service.local(user).send({ to: 'butler:red/missing', text: 'wait' });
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
      projectOf: () => scope, async deliver() {}, admitMail: () => ({ outcome: 'failed', reason: 'refused' }),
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

test('replies keep the original dispatch, local Machine IDs deliver locally and remote agents stay refused', async t => {
  const dispatch = { step: 'review', round: 1, session: idA };
  const f = fixture(t, { dispatchOf: id => id === idA ? dispatch : undefined });
  const from = await f.service.local(user).send({ to: agentA, text: 'one' });
  dispatch.round = 2;
  const second = await f.service.local(user).send({ to: agentA, text: 'two' });
  await assert.rejects(f.service.local(user).reply(from.id, { text: 'old' }), { code: 'CORE-409' });
  assert.equal((await f.service.local(stepA).inbox()).some(m => m.id === from.id), true);
  assert.equal((await f.service.local(stepA).status(second.id)).state, 'pending');
  const local = fixture(t, { machines: () => ['m-local'] });
  const sent = await local.service.local(user).send({ to: `session:${idB}@m-local`, text: 'on machine' });
  assert.equal(sent.to, `session:${idB}`);
  assert.equal((await local.service.local(stepA).inbox()).length, 0);
  await assert.rejects(local.service.local(user).send({ to: `agent:${idB}@m-remote`, text: 'no' }), { code: 'CORE-409' });
});



test('an AIHub user sender gets one durable local human notice on final failure and restart recovery', async t => {
  const state = mkdtempSync(join(tmpdir(), 'mail-aihub-notice-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const bus = { publish() {}, snapshotOf() {} };
  const first = createMailbox({ state, bus, projectOf: () => scope, async deliver() {},
    admitMail: () => ({ outcome: 'deferred', reason: 'offline', wait: false }) });
  const outcome = await first.ingest({ id: 'reply:peer', from: 'user:peer@aihub', to: `session:${idA}`, text: 'hello',
    hub: scope.hub, project: scope.project, scope, at: new Date().toISOString(), read: false, status: 'pending', source: 'user' });
  assert.equal(outcome, 'resume');
  const after = createMailbox({ state, bus, projectOf: () => scope, async deliver() {},
    admitMail: () => ({ outcome: 'failed', reason: 'session-archived' }) });
  await after.recover();
  const notices = (await after.local(user).inbox()).filter(row => row.notice === true);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.id, 'failure:reply:peer');
  assert.match(notices[0]?.text ?? '', /自动回投失败/);
  await after.recover();
  assert.equal((await after.local(user).inbox()).filter(row => row.notice === true).length, 1);
  const restarted = createMailbox({ state, bus, projectOf: () => scope, async deliver() {}, admitMail: () => ({ outcome: 'deferred' }) });
  await restarted.recover();
  assert.equal((await restarted.local(user).inbox()).filter(row => row.notice === true).length, 1);
});


test('migrate skips a consumed formal answer without routing or notifying', async t => {
  const calls: string[] = [];
  const f = fixture(t, {
    formalState: () => 'consumed',
    formal: () => { calls.push('formal'); return { address: `session:${idB}`, message: {} }; },
    recordFormal: () => { calls.push('record'); },
  });
  await f.service.for(user, scope).send('owner', 'butler:red/demo', { text: 'old answer', ref: { wi: 'wi_1' } });
  await f.service.migrate(scope, { session: idB, generation: 2 });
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
    { text: 'ask' });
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
  // A project butler (no wi) still sees every message.
  assert.equal((await f.service.for({ kind: 'butler' }, scope).inbox(from)).length, 4);
});

test('mail routing table: open tickets, waiting ticket butlers, draft tickets and both butler senders route by ticket state', async t => {
  const projectId = idB;
  const stepId = idA;
  const ticketA = '2faf1898-ea66-41bb-8a09-6fa48381bdee';
  const ticketWait = '3faf1898-ea66-41bb-8a09-6fa48381bdee';
  const open = new Set(['wi_a', 'wi_wait']);
  const f = fixture(t, {
    ticketOpen: (_scope, wi) => open.has(wi),
    resolveButler: (_scope, opts) => {
      if (opts?.fromTicketButler) return `session:${projectId}`;
      if (opts?.wi === 'wi_a') return `session:${ticketA}`;
      if (opts?.wi === 'wi_wait') return undefined;
      return `session:${projectId}`;
    },
  });
  const stepBox = f.service.for({ kind: 'step', session: stepId }, scope);
  const running = await stepBox.send(`session:${stepId}`, 'butler:red/demo', { text: 'running', ref: { wi: 'wi_a' } });
  assert.equal((await f.service.message(scope, running.id))?.to, `session:${ticketA}`);
  const waiting = await stepBox.send(`session:${stepId}`, 'butler:red/demo', { text: 'waiting', ref: { wi: 'wi_wait' } });
  assert.equal((await f.service.message(scope, waiting.id))?.to, 'butler:red/demo');
  assert.equal((await f.service.message(scope, waiting.id))?.status, 'pending');
  const draft = await f.service.local(user).send({ to: 'butler:red/demo', text: 'draft', ref: { wi: 'wi_draft' }, scope });
  assert.equal(draft.to, `session:${projectId}`);
  const ticketBox = f.service.for({ kind: 'butler', wi: 'wi_a' }, scope);
  const report = await ticketBox.send('butler:red/demo', 'butler:red/demo', { text: 'report', ref: { wi: 'wi_a' } });
  assert.equal((await f.service.message(scope, report.id))?.to, `session:${projectId}`);
  const toStep = await ticketBox.send('butler:red/demo', `session:${stepId}`, { text: 'to step' });
  assert.equal((await f.service.message(scope, toStep.id))?.to, `session:${stepId}`);
  const projectBox = f.service.for({ kind: 'butler' }, scope);
  const note = await projectBox.send('butler:red/demo', 'butler:red/demo', { text: 'note', ref: { wi: 'wi_a' } });
  assert.equal((await f.service.message(scope, note.id))?.to, `session:${ticketA}`);
  await f.service.migrate(scope, { session: ticketWait, generation: 1 }, 'wi_wait');
  assert.equal(rows(f.state, `session:${ticketWait}`).some(row => row.id === waiting.id && row.to === `session:${ticketWait}`), true);
});

test('pending mail in a previous ticket butler session is re-resolved by ticket state and ticket ownership, without loss or duplication', async t => {
  const projectId = idB;
  const oldId = idA;
  const newTicket = '2faf1898-ea66-41bb-8a09-6fa48381bdee';
  const otherTicket = '3faf1898-ea66-41bb-8a09-6fa48381bdee';
  const open = new Set(['wi_a', 'wi_b']);
  const f = fixture(t, {
    ticketOpen: (_scope, wi) => open.has(wi),
    resolveButler: (_scope, opts) => {
      if (opts?.wi === 'wi_a') return `session:${newTicket}`;
      if (opts?.wi === 'wi_b') return `session:${otherTicket}`;
      return `session:${projectId}`;
    },
  });
  f.admit = () => ({ outcome: 'deferred', reason: 'offline', wait: false });
  const seed = f.service.local(user);
  for (const [text, wi] of [['own', 'wi_a'], ['closed', 'wi_closed'], ['other-ticket', 'wi_b'], ['unowned', undefined]] as const) {
    await seed.send({ to: `session:${oldId}`, text, ...(wi ? { ref: { wi } } : {}), scope });
  }
  f.admit = () => ({ outcome: 'accepted' });
  await f.service.migrateSession(scope, oldId, 'wi_a');
  const texts = (address: string) => rows(f.state, `session:${address}`).filter(row => typeof row.text === 'string').map(row => row.text as string).sort();
  assert.deepEqual(texts(newTicket), ['own', 'unowned']);
  assert.deepEqual(texts(otherTicket), ['other-ticket']);
  assert.deepEqual(texts(projectId), ['closed']);
  const oldRows = rows(f.state, `session:${oldId}`);
  const oldIds = oldRows.filter(row => typeof row.text === 'string').map(row => row.id as string).sort();
  const delivered = oldRows.filter(row => typeof row.status === 'string' && row.state === 'delivered').map(row => row.status as string).sort();
  assert.deepEqual(delivered, oldIds);
  await f.service.migrateSession(scope, oldId, 'wi_a');
  assert.deepEqual(texts(newTicket), ['own', 'unowned']);
});

test('mail from a ticket butler stays project mail when the project butler is absent across migrate, migrateSession and inbox filters', async t => {
  const maybeRows = (state: string, address: string) => {
    try { return rows(state, address); } catch { return []; }
  };
  const projectId = idB;
  const oldId = idA;
  const ticketId = '2faf1898-ea66-41bb-8a09-6fa48381bdee';
  const newTicket = '3faf1898-ea66-41bb-8a09-6fa48381bdee';
  let projectUp = false;
  const f = fixture(t, {
    ticketOpen: (_scope, wi) => wi === 'wi_a',
    resolveButler: (_scope, opts) => {
      if (opts?.fromTicketButler) return projectUp ? `session:${projectId}` : undefined;
      if (opts?.wi === 'wi_a') return `session:${ticketId}`;
      return projectUp ? `session:${projectId}` : undefined;
    },
  });
  const ticketBox = f.service.for({ kind: 'butler', wi: 'wi_a' }, scope);
  const sent = await ticketBox.send('butler:red/demo', 'butler:red/demo', { text: 'report', ref: { wi: 'wi_a' } });
  const stored = await f.service.message(scope, sent.id);
  assert.equal(stored?.to, 'butler:red/demo');
  assert.equal((stored as unknown as { fromTicketButler?: boolean })?.fromTicketButler, true);
  assert.equal((await ticketBox.inbox('butler:red/demo')).some(message => message.id === sent.id), false);
  await assert.rejects(ticketBox.ack('butler:red/demo', sent.id), { code: 'AUTH-403' });
  await f.service.migrate(scope, { session: ticketId, generation: 1 }, 'wi_a');
  assert.equal(maybeRows(f.state, `session:${ticketId}`).some(row => row.id === sent.id), false);
  assert.equal((await ticketBox.inbox('butler:red/demo', { unread: true })).some(message => message.id === sent.id), false);
  projectUp = true;
  await f.service.migrate(scope, { session: projectId, generation: 1 });
  assert.equal(rows(f.state, `session:${projectId}`).some(row => row.id === sent.id), true);

  const oldDispatch = { step: 'old', round: 1, session: oldId };
  const projectDispatch = { step: 'project', round: 2, session: projectId, generation: 4 };
  const g = fixture(t, {
    ticketOpen: (_scope, wi) => wi === 'wi_a',
    dispatchOf: id => id === oldId ? oldDispatch : id === projectId ? projectDispatch : undefined,
    resolveButler: (_scope, opts) => {
      if (opts?.fromTicketButler) return `session:${projectId}`;
      if (opts?.wi === 'wi_a') return `session:${newTicket}`;
      return `session:${projectId}`;
    },
  });
  const oldTicketBox = g.service.for({ kind: 'butler', wi: 'wi_a' }, scope);
  const oldSent = await oldTicketBox.send('butler:red/demo', `session:${oldId}`, { text: 'old ticket report', ref: { wi: 'wi_a' } });
  assert.deepEqual(rows(g.state, `session:${oldId}`).find(row => row.id === oldSent.id)?.toDispatch, oldDispatch);
  await g.service.migrateSession(scope, oldId, 'wi_a');
  assert.equal(maybeRows(g.state, `session:${newTicket}`).some(row => row.id === oldSent.id), false);
  const moved = rows(g.state, `session:${projectId}`).find(row => row.id === oldSent.id);
  assert.equal(moved?.text, 'old ticket report');
  assert.deepEqual(moved?.toDispatch, { step: 'project', round: 2, session: projectId, generation: 4 });
  assert.equal(moved?.toGeneration, 4);
});

test('migrate keeps open-ticket mail for its ticket butler and projects only closed or unanchored mail', async t => {
  const f = fixture(t, { ticketOpen: (_scope, wi) => wi === 'wi_open' });
  const from = 'butler:red/demo';
  for (const [text, wi] of [['open', 'wi_open'], ['closed', 'wi_closed'], ['none', undefined]] as const) {
    await f.service.local({ kind: 'user' }).send({ to: from, text, ...(wi ? { ref: { wi } } : {}), scope });
  }
  await f.service.migrate(scope, { session: idB, generation: 2 });
  const inB = rows(f.state, `session:${idB}`).filter(row => typeof row.text === 'string');
  assert.deepEqual(inB.map(row => row.text).sort(), ['closed', 'none']);
  assert.deepEqual((await f.service.for({ kind: 'butler' }, scope).inbox(from, { unread: true })).map(row => row.text), ['open']);
  await f.service.migrate(scope, { session: idA, generation: 1 }, 'wi_open');
  assert.deepEqual(rows(f.state, `session:${idA}`).filter(row => typeof row.text === 'string').map(row => row.text), ['open']);
  assert.equal((await f.service.for({ kind: 'butler' }, scope).inbox(from, { unread: true })).length, 0);
});
