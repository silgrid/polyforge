import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createDirectory, createMailbox, type MailAdmitResult, type MailboxPorts, type MemberMailboxPort, type Message } from '@polyforge/messaging';

const scope = { hub: 'red', project: 'demo' };
const ws = '/srv/work/alpha';
const fixedA = '0faf1898-ea66-41bb-8a09-6fa48381bdee';
const fixedB = '1faf1898-ea66-41bb-8a09-6fa48381bdee';
const fixedC = '2faf1898-ea66-41bb-8a09-6fa48381bdee';
const fixedButler = '3faf1898-ea66-41bb-8a09-6fa48381bdee';
const sesA = '4faf1898-ea66-41bb-8a09-6fa48381bdee';
const sesB = '5faf1898-ea66-41bb-8a09-6fa48381bdee';
const sesB2 = '6faf1898-ea66-41bb-8a09-6fa48381bdee';
const sesC = 'bfaf1898-ea66-41bb-8a09-6fa48381bdee';
const butlerSes = '7faf1898-ea66-41bb-8a09-6fa48381bdee';
const butlerSes2 = '8faf1898-ea66-41bb-8a09-6fa48381bdee';
const projectSes = '9faf1898-ea66-41bb-8a09-6fa48381bdee';
const user = { kind: 'user' } as const;
const addressOf = (id: string) => `agent:${id}@localhost` as const;
const openLane = { agents: { alpha: fixedA, beta: fixedB, gamma: fixedC }, butler: fixedButler, woken: {} };

test('directory lists every member step and the ticket butler by fixed address with current or woken sessions mapped', () => {
  const dir = createDirectory({
    sessions: [
      { id: sesA, harness: 'pi', cwd: ws, workspace: ws },
      { id: sesB, harness: 'claude', cwd: ws, workspace: ws },
      { id: sesC, harness: 'pi', cwd: ws, workspace: ws },
      { id: butlerSes, harness: 'pi', cwd: ws, kind: 'butler', butler: { cell: 'alpha', project: 'demo', generation: 1, wi: 'wi_1' } },
    ],
    mappings: [{ cell: 'alpha', workspace: ws, projects: ['demo'] }],
    executions: [{
      cell: 'alpha', project: 'demo', wi: 'wi_1', status: 'active', step: 'alpha', round: 2, session: sesA, workspace: ws,
      members: { agents: openLane.agents, butler: fixedButler, woken: { beta: { session: sesB, live: true }, gamma: { session: sesC, live: false } } },
    }],
    butlers: [{ cell: 'alpha', project: 'demo', generation: 1, wi: 'wi_1', session: butlerSes, state: 'running' }],
  });
  const ticket = dir.list(user, { wi: 'wi_1' });
  assert.deepEqual(ticket.map(member => [member.role, member.member, member.address, member.dispatch?.session, member.dispatch?.round, member.state]), [
    ['butler', 'butler', addressOf(fixedButler), undefined, undefined, 'running'],
    ['step', 'alpha', addressOf(fixedA), sesA, 2, 'running'],
    ['step', 'beta', addressOf(fixedB), sesB, 0, 'running'],
    ['step', 'gamma', addressOf(fixedC), sesC, 0, 'idle'],
  ]);
  assert.equal(dir.resolve(user, addressOf(fixedB)).kind, 'unique');
  assert.equal(dir.resolve(user, addressOf(fixedC)).kind, 'unique');
  assert.equal(dir.resolve(user, addressOf(fixedButler)).kind, 'unique');
  assert.equal(dir.resolve(user, { member: 'gamma', wi: 'wi_1' }).kind, 'unique');
  assert.deepEqual(dir.list(user), [], 'step and woken sessions are not also listed as ordinary sessions');
});

test('fixed step addresses stay unchanged across rework and a resumed round while the session changes', () => {
  let execution = {
    cell: 'alpha', project: 'demo', wi: 'wi_1', status: 'active', step: 'alpha', round: 2, session: sesA, workspace: ws,
    members: { agents: openLane.agents, butler: fixedButler, woken: {} as Record<string, { session: string }> },
  };
  const dir = createDirectory(() => ({
    sessions: [{ id: sesA, harness: 'pi', cwd: ws, workspace: ws }, { id: sesB2, harness: 'pi', cwd: ws, workspace: ws }],
    mappings: [{ cell: 'alpha', workspace: ws, projects: ['demo'] }],
    executions: [execution],
  }));
  assert.deepEqual(dir.list(user, { wi: 'wi_1', role: 'step' }).map(m => [m.member, m.address, m.dispatch?.session]),
    [['alpha', addressOf(fixedA), sesA], ['beta', addressOf(fixedB), undefined], ['gamma', addressOf(fixedC), undefined]]);
  execution = { ...execution, step: 'beta', round: 4, session: sesB2, members: { ...execution.members } };
  assert.deepEqual(dir.list(user, { wi: 'wi_1', role: 'step' }).map(m => [m.member, m.address, m.dispatch?.session, m.dispatch?.round]),
    [['alpha', addressOf(fixedA), undefined, undefined], ['beta', addressOf(fixedB), sesB2, 4], ['gamma', addressOf(fixedC), undefined, undefined]]);
});

function fixture(t: TestContext, extra: Partial<MailboxPorts> = {}) {
  const state = mkdtempSync(join(tmpdir(), 'mail-fixed-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const current: { alpha?: string; beta?: string; butler?: string; ended?: boolean } = { alpha: sesA, butler: butlerSes };
  const calls: { address: string; id: string }[] = [];
  const echoes: string[] = [];
  let admit: () => MailAdmitResult = () => ({ outcome: 'accepted' });
  let dispatch = { step: 'alpha', round: 1, session: sesA };
  const port: MemberMailboxPort = {
    fixedStep: session => session === sesA ? `session:${fixedA}` :
      ([sesB, sesB2].includes(session) ? `session:${fixedB}` : undefined),
    resolve: address => {
      if (address === `session:${fixedA}`) return { kind: 'step', wi: 'wi_1', ...(current.alpha ? { session: `session:${current.alpha}` as const } : {}) };
      if (address === `session:${fixedB}`) return { kind: 'step', wi: 'wi_1', ...(current.beta ? { session: `session:${current.beta}` as const } : {}) };
      if (address === `session:${fixedButler}`) {
        return { kind: 'butler', wi: 'wi_1', target: current.ended ? undefined : current.butler ? `session:${current.butler}` as const : `butler:red/demo` as const };
      }
      return undefined;
    },
  };
  const start = (over: Partial<MailboxPorts> = {}) => createMailbox({
    state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => scope, members: port, dispatchOf: () => dispatch,
    async deliver() { throw new Error('admitMail expected'); },
    admitMail(input) { calls.push({ address: input.address, id: input.message.id }); return admit(); },
    echoed(input) { echoes.push(input.address); return false; },
    ...extra, ...over,
  });
  return {
    state, current, calls, echoes, start, service: start(),
    set admit(value: typeof admit) { admit = value; },
    set dispatch(value: typeof dispatch) { dispatch = value; },
  };
}

test('sending to an unstarted fixed step stores pending mail without CORE-404; it survives restart and delivers once the session is current', async t => {
  const f = fixture(t);
  f.admit = () => ({ outcome: 'deferred', reason: 'member-not-started', wait: false });
  const sender = { kind: 'step' as const, address: addressOf(fixedA), dispatch: { step: 'alpha', round: 1, session: sesA } };
  const sent = await f.service.local(sender).send({ to: addressOf(fixedB), text: 'please review', workItem: 'wi_1' });
  assert.equal(sent.state, 'pending');
  assert.deepEqual({ from: sent.from, to: sent.to }, { from: `session:${fixedA}`, to: `session:${fixedB}` });
  assert.equal(f.calls[0]?.address, `session:${fixedB}`, 'admitMail gets the fixed member address');
  const stored = (await f.service.local(sender).status(sent.id));
  assert.equal(stored.from, `session:${fixedA}`);
  assert.equal(stored.to, `session:${fixedB}`);
  const pending = (await f.service.local(sender).inbox()).find(message => message.id === sent.id);
  assert.equal(pending?.toDispatch, undefined, 'step-to-step ordinary mail is not bound to a dispatch round');

  // Restart: the queue is still in the fixed mailbox, still pending.
  f.current.beta = sesB;
  f.admit = () => ({ outcome: 'accepted', queued: true });
  const restarted = f.start();
  const before = f.calls.length;
  await restarted.resume(sesB);
  assert.equal(f.calls.length, before + 1);
  assert.equal(f.calls.at(-1)?.address, `session:${fixedB}`);
  restarted.sessionRow(sesB, { type: 'message_end', message: { role: 'user', requestId: sent.id } });
  assert.equal((await restarted.local(sender).status(sent.id)).state, 'delivered');
  assert.equal(f.echoes.includes(`session:${fixedB}`), true, 'echoed is checked by fixed address');
});

test('reply targets stay fixed, ordinary step replies ignore round stamps, and ticket butlers route to their current session', async t => {
  const f = fixture(t);
  const alpha = f.service.local({ kind: 'step', address: addressOf(fixedA) });
  const beta = f.service.local({ kind: 'step', address: addressOf(fixedB) });
  f.admit = () => ({ outcome: 'accepted' });
  const sent = await alpha.send({ to: addressOf(fixedB), text: 'take a look', workItem: 'wi_1' });
  f.current.beta = sesB;
  const received = await beta.send({ to: addressOf(fixedA), text: 'done' });
  assert.equal(received.to, `session:${fixedA}`);
  // A newer round must not turn an ordinary step reply into a stale-dispatch refusal.
  f.dispatch = { step: 'alpha', round: 5, session: sesA };
  const reply = await beta.reply(sent.id, { text: 'all clear' });
  assert.equal(reply.to, `session:${fixedA}`);
  assert.equal(reply.from, `session:${fixedB}`);
  const toButler = await alpha.send({ to: addressOf(fixedButler), text: 'please decide' });
  assert.equal(toButler.to, `session:${butlerSes}`);
  f.current.butler = butlerSes2;
  const afterGeneration = await alpha.send({ to: addressOf(fixedButler), text: 'new butler' });
  assert.equal(afterGeneration.to, `session:${butlerSes2}`);
  delete f.current.butler;
  const queued = await alpha.send({ to: addressOf(fixedButler), text: 'no current butler' });
  assert.equal(queued.to, 'butler:red/demo');
});

test('hold, resume, expire and echoes all use the fixed mailbox; ticket end fails pending mail into the sender fixed inbox', async t => {
  const f = fixture(t);
  f.admit = () => ({ outcome: 'deferred', reason: 'busy', wait: false });
  const alpha = f.service.local({ kind: 'step', address: addressOf(fixedA) });
  const owner = f.service.local(user);
  const held = await owner.send({ to: addressOf(fixedA), text: 'while holding' });
  await f.service.hold(sesA);
  assert.equal((await owner.status(held.id)).state, 'pending');
  f.admit = () => ({ outcome: 'accepted', queued: true });
  await f.service.resume(sesA);
  assert.equal((await owner.status(held.id)).state, 'pending', 'accepted mail waits for its echo in the fixed mailbox');
  f.service.sessionRow(sesA, { type: 'message_end', message: { role: 'user', requestId: held.id } });
  assert.equal((await owner.status(held.id)).state, 'delivered');
  assert.equal(f.calls.at(-1)?.address, `session:${fixedA}`);

  // Ordinary step mail is not expired by a dispatch ending; formal owner answers still are.
  f.dispatch = { step: 'alpha', round: 1, session: sesA };
  const ordinary = await alpha.send({ to: addressOf(fixedB), text: 'stay pending' });
  await f.service.expireDispatch(sesA, 'dispatch-ended', { step: 'alpha', round: 1, session: sesA });
  assert.equal((await alpha.status(ordinary.id)).state, 'pending');
  const run = { wi: 'wi_1', lane: { project: 'demo' }, status: 'active', step: 'alpha', round: 1, session: sesA };
  const formal = await f.service.answer(scope, run, 'formal words');
  assert.equal(formal.delivered, false);
  await f.service.expireDispatch(sesA, 'dispatch-ended', { step: 'alpha', round: 1, session: sesA });
  assert.equal((await alpha.status(formal.id)).state, 'failed');

  // Ticket end fails pending mail for its members and leaves a failure notice in the fixed sender inbox.
  const pending = await alpha.send({ to: addressOf(fixedB), text: 'after ticket closes', workItem: 'wi_1' });
  await f.service.expireTicket(scope, 'wi_1');
  assert.equal((await alpha.status(pending.id)).state, 'failed');
  const notices = (await alpha.inbox()).filter(message => message.notice === true && message.text.includes(pending.id));
  assert.equal(notices.length, 1);
  const other = await owner.send({ to: addressOf(fixedC), text: 'other ticket', workItem: 'wi_2', scope });
  await f.service.expireTicket(scope, 'wi_1');
  assert.equal((await owner.status(other.id)).state, 'pending');
});

test('a fixed address that does not exist still delivers only after the member resolver knows it', async t => {
  const f = fixture(t);
  f.admit = () => ({ outcome: 'accepted' });
  const owner = f.service.local(user);
  const sent = await owner.send({ to: addressOf(fixedC), text: 'hello gamma', scope });
  assert.equal(sent.state, 'pending');
  // Without a current alpha session the resolver reports a step with no session; delivery stays pending.
  f.current.alpha = undefined;
  const again = await owner.send({ to: addressOf(fixedA), text: 'no current session', scope });
  assert.equal(again.state, 'pending');
  const msg = (await f.service.message(scope, again.id)) as Message;
  assert.equal(msg.to, `session:${fixedA}`);
  assert.equal(msg.from, 'user:owner@localhost');
});

test('closing a session releases claimed ordinary step mail and its availability watch for the next session', async t => {
  const f = fixture(t);
  f.current.beta = sesB;
  f.admit = () => ({ outcome: 'accepted', queued: true });
  const alpha = f.service.local({ kind: 'step', address: addressOf(fixedA) });
  const sent = await alpha.send({ to: addressOf(fixedB), text: 'in flight', workItem: 'wi_1' });
  assert.equal(sent.state, 'pending');
  assert.equal(f.calls.length, 1);
  await f.service.expireDispatch(sesB);
  assert.equal((await alpha.status(sent.id)).state, 'pending');
  f.current.beta = sesB2;
  await f.service.resume(sesB2);
  assert.equal(f.calls.length, 2, 'the next session admits the released ordinary mail again');
  f.service.sessionRow(sesB2, { type: 'message_end', message: { role: 'user', requestId: sent.id } });
  assert.equal((await alpha.status(sent.id)).state, 'delivered');
});

test('expireDispatch stops the stale availability watch for ordinary step mail', async t => {
  const watched: string[] = [];
  const stopped: string[] = [];
  const f = fixture(t, { available: input => { watched.push(input.id); return () => { stopped.push(input.id); }; } });
  f.current.beta = sesB;
  f.admit = () => ({ outcome: 'deferred', reason: 'turn-busy', wait: true });
  const alpha = f.service.local({ kind: 'step', address: addressOf(fixedA) });
  await alpha.send({ to: addressOf(fixedB), text: 'busy', workItem: 'wi_1' });
  assert.deepEqual(watched, [sesB]);
  await f.service.expireDispatch(sesB);
  assert.deepEqual(stopped, [sesB]);
  f.current.beta = sesB2;
  await f.service.resume(sesB2);
  assert.deepEqual(watched, [sesB, sesB2]);
});

test('takeForDispatch hands out ordinary step mail without a stamp and matches formal owner answers by dispatch', async t => {
  const f = fixture(t);
  f.admit = () => ({ outcome: 'deferred', wait: false });
  const alpha = f.service.local({ kind: 'step', address: addressOf(fixedA) });
  const ordinary = await alpha.send({ to: addressOf(fixedB), text: 'ordinary', workItem: 'wi_1' });
  assert.equal((await f.service.takeForDispatch(sesB, { step: 'beta', round: 0, session: sesB }))?.id, ordinary.id);
  f.dispatch = { step: 'beta', round: 1, session: sesB };
  const run = { wi: 'wi_1', lane: { project: 'demo' }, status: 'active', step: 'beta', round: 1, session: sesB };
  const formal = await f.service.answer(scope, run, 'formal words');
  assert.equal(await f.service.takeForDispatch(sesB, { step: 'beta', round: 2, session: sesB }), undefined);
  assert.equal((await f.service.takeForDispatch(sesB, { step: 'beta', round: 1, session: sesB }))?.id, formal.id);
});

test('butler and owner ordinary mail to a step is not round-bound, while butler replies keep working after a round moves', async t => {
  const f = fixture(t);
  f.current.beta = sesB;
  f.admit = () => ({ outcome: 'deferred', wait: false });
  const alpha = f.service.local({ kind: 'step', address: addressOf(fixedB) });
  const butler = f.service.local({ kind: 'butler', address: addressOf(fixedButler), generation: 1 });
  const owner = f.service.local(user);
  const fromButler = await butler.send({ to: addressOf(fixedB), text: 'butler ordinary', workItem: 'wi_1' });
  const storedButler = (await alpha.inbox()).find(message => message.id === fromButler.id);
  assert.equal(storedButler?.toDispatch, undefined);
  await f.service.expireDispatch(sesB);
  assert.equal((await butler.status(fromButler.id)).state, 'pending');
  const fromOwner = await owner.send({ to: addressOf(fixedB), text: 'owner ordinary', workItem: 'wi_1' });
  const storedOwner = (await alpha.inbox()).find(message => message.id === fromOwner.id);
  assert.equal(storedOwner?.toDispatch, undefined);
  await f.service.expireDispatch(sesB);
  assert.equal((await owner.status(fromOwner.id)).state, 'pending');
  const viaBind = await f.service.for({ kind: 'butler' }, scope).send('butler:red/demo', `session:${fixedB}`, { text: 'bind ordinary' });
  assert.equal((await alpha.inbox()).find(message => message.id === viaBind.id)?.toDispatch, undefined);
  f.dispatch = { step: 'alpha', round: 3, session: sesA };
  const reply = await butler.reply(fromButler.id, { text: 'follow up' });
  assert.equal(reply.to, `session:${fixedB}`);
});

test('mail to a fixed ticket butler uses its ticket as workItem when no session is bound', async t => {
  const f = fixture(t, { resolveButler: (_scope, wi) => wi === 'wi_1' ? undefined : `session:${projectSes}` });
  delete f.current.butler;
  const owner = f.service.local(user);
  const sent = await owner.send({ to: addressOf(fixedButler), text: 'to ticket butler', scope });
  assert.equal(sent.to, 'butler:red/demo');
  assert.equal((await f.service.message(scope, sent.id))?.workItem, 'wi_1');
  const step = f.service.local({ kind: 'step', address: addressOf(fixedA) });
  const fromStep = await step.send({ to: addressOf(fixedButler), text: 'from ticket alpha', workItem: 'wi_2', scope });
  assert.equal(fromStep.to, 'butler:red/demo');
  assert.equal((await f.service.message(scope, fromStep.id))?.workItem, 'wi_1');
});

test('a step writes to its own ticket butler whatever ticket the letter is about', async t => {
  const f = fixture(t, { resolveButler: (_scope, wi) => wi === 'wi_1' ? `session:${butlerSes}` : `session:${projectSes}` });
  const letter = { text: 'about another ticket', ref: { wi: 'wi_2' } };
  const direct = await f.service.local({ kind: 'step', address: addressOf(fixedA) }).send({ to: 'butler:red/demo', ...letter, workItem: 'wi_1', scope });
  assert.equal(direct.to, `session:${butlerSes}`);
  const bound = await f.service.for({ kind: 'step', session: sesA }, scope).send(`session:${sesA}`, 'butler:red/demo', letter);
  assert.equal(bound.to, `session:${butlerSes}`);
  for (const { id } of [direct, bound]) {
    const kept = await f.service.message(scope, id);
    assert.deepEqual([kept?.workItem, kept?.ref?.wi], ['wi_1', 'wi_2']);
  }
});

test('bind send keeps step and butler project boundaries and butler machine lookup', async t => {
  const f = fixture(t, { projectOf: () => ({ hub: 'red', project: 'other' }) });
  const butler = f.service.for({ kind: 'butler' }, scope);
  await assert.rejects(butler.send('butler:red/demo', `session:${fixedB}`, { text: 'x' }), { code: 'AUTH-403' });
  const step = f.service.for({ kind: 'step', session: sesA }, scope);
  await assert.rejects(step.send(`session:${sesA}`, `session:${fixedB}`, { text: 'x' }), { code: 'AUTH-403' });
  const g = fixture(t, { projectOf: (_id, machine) => machine === 'mac2' ? scope : undefined });
  await assert.rejects(g.service.for({ kind: 'butler' }, scope).send('butler:red/demo', 'session:zzz@mac2', { text: 'x' }), { code: 'CORE-404' });
});

test('ticket end fails what its members and its butler never got, and reads the questions nobody answered', async t => {
  const f = fixture(t);
  f.admit = () => ({ outcome: 'accepted', queued: true });
  const sender = f.service.local({ kind: 'butler', address: addressOf(fixedButler), generation: 1 });
  const toProject = await sender.send({ to: `session:${projectSes}`, text: 'ticket finished', workItem: 'wi_1', scope });
  const owner = f.service.local(user);
  const toLogical = await owner.send({ to: 'butler:red/demo', text: 'late', ref: { wi: 'wi_1' }, scope });
  const toOther = await owner.send({ to: 'butler:red/demo', text: 'other ticket', ref: { wi: 'wi_2' }, scope });
  const read = await owner.send({ to: 'butler:red/demo', text: 'already read', ref: { wi: 'wi_1' }, scope });
  const butlerBox = f.service.for({ kind: 'butler', wi: 'wi_1' }, scope);
  await butlerBox.ack('butler:red/demo', read.id);
  for (const wi of ['wi_1', 'wi_2']) await butlerBox.send('butler:red/demo', 'owner', { text: 'which?', ref: { wi } });
  const alpha = f.service.local({ kind: 'step', address: addressOf(fixedA) });
  const toMember = await alpha.send({ to: addressOf(fixedB), text: 'to beta', workItem: 'wi_1' });
  await f.service.expireTicket(scope, 'wi_1');
  assert.equal((await sender.status(toProject.id)).state, 'pending');
  assert.deepEqual([(await owner.status(toLogical.id)).state, (await owner.status(toLogical.id)).reason], ['failed', 'ticket-ended']);
  assert.deepEqual((await owner.inbox()).filter(message => message.notice).map(message => message.id), [`failure:${toLogical.id}`]);
  assert.equal((await owner.status(toOther.id)).state, 'pending');
  assert.deepEqual((await f.service.for(user, scope).inbox('owner', { unread: true })).map(message => message.ref?.wi), ['wi_2']);
  assert.equal((await alpha.status(toMember.id)).state, 'failed');

  const g = fixture(t, { butlerTicket: id => id === butlerSes ? 'wi_1' : undefined });
  g.admit = () => ({ outcome: 'accepted', queued: true });
  const ownerG = g.service.local(user);
  const toTicketButler = await ownerG.send({ to: addressOf(fixedButler), text: 'to ticket butler', workItem: 'wi_1', scope });
  assert.equal(toTicketButler.to, `session:${butlerSes}`);
  const unnamed = await ownerG.send({ to: `session:${butlerSes}`, text: 'no ticket named' });
  g.current.ended = true;
  await g.service.expireTicket(scope, 'wi_1');
  assert.equal((await ownerG.status(unnamed.id)).state, 'failed');
  assert.equal((await ownerG.status(toTicketButler.id)).state, 'failed');
  const count = (await ownerG.inbox()).length;
  await assert.rejects(ownerG.send({ to: addressOf(fixedButler), text: 'too late' }), { code: 'CORE-409', detail: '票已结束' });
  assert.equal((await ownerG.inbox()).length, count);
});

test('resume delivers pending mail without changing the stored message', async t => {
  const delivered: string[] = [];
  const f = fixture(t, {
    admitMail: undefined,
    deliver: async input => { delivered.push(input.text); },
  });
  await f.service.hold(sesA);
  const owner = f.service.local(user);
  const sent = await owner.send({ to: addressOf(fixedA), text: 'body text', scope });
  assert.equal((await owner.status(sent.id)).state, 'pending');
  await f.service.resume(sesA, 'ordinary');
  assert.deepEqual(delivered, ['body text']);
  const stored = (await f.service.local({ kind: 'step', address: addressOf(fixedA) }).inbox()).find(message => message.id === sent.id);
  assert.equal(stored?.text, 'body text');
});

test('a ticket butler resolves members in its own ticket, while the user sees ambiguity across tickets', () => {
  const fixedD = 'afaf1898-ea66-41bb-8a09-6fa48381bdee';
  const fixedButler2 = 'bfaf1898-ea66-41bb-8a09-6fa48381bdee';
  const dir = createDirectory({
    mappings: [{ cell: 'alpha', workspace: ws, projects: ['demo'] }],
    executions: [
      { cell: 'alpha', project: 'demo', wi: 'wi_1', status: 'active', step: 'alpha', round: 1, session: sesA,
        members: { agents: { alpha: fixedA, beta: fixedB }, butler: fixedButler, woken: {} } },
      { cell: 'alpha', project: 'demo', wi: 'wi_2', status: 'active', step: 'alpha', round: 1, session: sesB2,
        members: { agents: { alpha: fixedD, beta: fixedC }, butler: fixedButler2, woken: {} } },
    ],
  });
  assert.equal(dir.resolve(user, { member: 'alpha' }).kind, 'ambiguous');
  const own = dir.resolve({ kind: 'butler', cell: 'alpha', project: 'demo', wi: 'wi_1' }, { member: 'alpha' });
  assert.equal(own.kind === 'unique' && own.member.address, addressOf(fixedA));
  const other = dir.resolve({ kind: 'butler', cell: 'alpha', project: 'demo', wi: 'wi_2' }, { member: 'alpha' });
  assert.equal(other.kind === 'unique' && other.member.address, addressOf(fixedD));
});

test('bind step send uses the fixed address as sender', async t => {
  const f = fixture(t);
  f.admit = () => ({ outcome: 'accepted' });
  const box = f.service.for({ kind: 'step', session: sesA }, scope);
  const sent = await box.send(`session:${sesA}`, 'butler:red/demo', { text: 'ask', ref: { wi: 'wi_1' } });
  const stored = (await f.service.for({ kind: 'butler' }, scope).inbox('butler:red/demo')).find(message => message.id === sent.id);
  assert.equal(stored?.from, `session:${fixedA}`);
});

test('failure notices for a fixed ticket butler go to its current session box', async t => {
  const f = fixture(t);
  f.admit = () => ({ outcome: 'failed', reason: 'refused' });
  const butler = f.service.local({ kind: 'butler', address: addressOf(fixedButler), generation: 1 });
  const sent = await butler.send({ to: addressOf(fixedB), text: 'will fail', workItem: 'wi_1' });
  assert.equal(sent.state, 'failed');
  const currentBox = f.service.local({ kind: 'butler', address: `session:${butlerSes}` as const });
  const notices = (await currentBox.inbox()).filter(message => message.notice === true && message.text.includes(sent.id));
  assert.equal(notices.length, 1);
});

test('an unstarted fixed member without admitMail stays pending as later delivery', async t => {
  const delivered: string[] = [];
  const f = fixture(t, { admitMail: undefined, deliver: async input => { delivered.push(input.text); } });
  const owner = f.service.local(user);
  const sent = await owner.send({ to: addressOf(fixedB), text: 'wait for beta', scope });
  assert.equal(sent.state, 'pending');
  assert.deepEqual(delivered, []);
});

test('ingest converts a concrete step session recipient to its fixed mailbox', async t => {
  const f = fixture(t);
  f.admit = () => ({ outcome: 'accepted' });
  const outcome = await f.service.ingest({
    id: 'incoming-fixed', from: 'user:peer@aihub', to: `session:${sesA}` as const, text: 'incoming',
    hub: scope.hub, project: scope.project, scope, at: new Date().toISOString(),
    read: false, status: 'pending', source: 'user',
  });
  assert.equal(outcome, 'resume');
  const inbox = await f.service.local({ kind: 'step', address: addressOf(fixedA) }).inbox();
  assert.equal(inbox.some(message => message.id === 'incoming-fixed'), true);
});

test('ticket end leaves pending mail in other projects alone', async t => {
  const f = fixture(t);
  f.admit = () => ({ outcome: 'accepted', queued: true });
  const owner = f.service.local(user);
  const sent = await owner.send({ to: addressOf(fixedB), text: 'other project', workItem: 'wi_1',
    scope: { hub: 'red', project: 'other' } });
  await f.service.expireTicket(scope, 'wi_1');
  assert.equal((await owner.status(sent.id)).state, 'pending');
});

test('a ticket butler with a fixed address is listed even before its session exists', () => {
  const dir = createDirectory({
    mappings: [{ cell: 'alpha', workspace: ws, projects: ['demo'] }],
    executions: [{ cell: 'alpha', project: 'demo', wi: 'wi_1', status: 'active', step: 'alpha', round: 1, session: sesA,
      members: { agents: { alpha: fixedA }, butler: fixedButler, woken: {} } }],
    butlers: [{ cell: 'alpha', project: 'demo', generation: 1, wi: 'wi_1', state: 'starting' }],
  });
  const listed = dir.list(user, { role: 'butler', wi: 'wi_1' });
  assert.deepEqual(listed.map(member => [member.address, member.generation, member.state]),
    [[addressOf(fixedButler), 1, 'starting']]);
});
