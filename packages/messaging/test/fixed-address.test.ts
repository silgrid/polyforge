import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createDirectory, createMailbox, ticketChannel, type MailAdmitResult, type MemberMailboxPort, type Message } from '@polyforge/messaging';

const scope = { hub: 'red', project: 'demo' };
const ws = '/srv/work/alpha';
const fixedA = '0faf1898-ea66-41bb-8a09-6fa48381bdee';
const fixedB = '1faf1898-ea66-41bb-8a09-6fa48381bdee';
const fixedC = '2faf1898-ea66-41bb-8a09-6fa48381bdee';
const fixedButler = '3faf1898-ea66-41bb-8a09-6fa48381bdee';
const sesA = '4faf1898-ea66-41bb-8a09-6fa48381bdee';
const sesB = '5faf1898-ea66-41bb-8a09-6fa48381bdee';
const sesB2 = '6faf1898-ea66-41bb-8a09-6fa48381bdee';
const butlerSes = '7faf1898-ea66-41bb-8a09-6fa48381bdee';
const butlerSes2 = '8faf1898-ea66-41bb-8a09-6fa48381bdee';
const owned = (seq = 1) => [{ seq, change: { kind: 'run.opened', settings: {} } }];
const user = { kind: 'user' } as const;
const addressOf = (id: string) => `agent:${id}@localhost` as const;
const openLane = { agents: { alpha: fixedA, beta: fixedB, gamma: fixedC }, butler: fixedButler, woken: {} };

test('directory lists every member step and the ticket butler by fixed address with current or woken sessions mapped', () => {
  const dir = createDirectory({
    sessions: [
      { id: sesA, harness: 'pi', cwd: ws, workspace: ws },
      { id: sesB, harness: 'claude', cwd: ws, workspace: ws },
      { id: butlerSes, harness: 'pi', cwd: ws, kind: 'butler', butler: { cell: 'alpha', project: 'demo', generation: 1, wi: 'wi_1' } },
    ],
    mappings: [{ cell: 'alpha', workspace: ws, projects: ['demo'] }],
    executions: [{
      cell: 'alpha', project: 'demo', wi: 'wi_1', status: 'active', step: 'alpha', round: 2, session: sesA, workspace: ws,
      ledger: owned(),
      members: { agents: openLane.agents, butler: fixedButler, woken: { beta: { session: sesB, live: true } } },
    }],
    butlers: [{ cell: 'alpha', project: 'demo', generation: 1, wi: 'wi_1', session: butlerSes, state: 'running' }],
  });
  const channel = ticketChannel('alpha', 'demo', 'wi_1', 1);
  const ticket = dir.list(user, { channel });
  assert.deepEqual(ticket.map(member => [member.role, member.member, member.address, member.dispatch?.session, member.dispatch?.round, member.state]), [
    ['butler', 'butler', addressOf(fixedButler), undefined, undefined, 'running'],
    ['step', 'alpha', addressOf(fixedA), sesA, 2, 'running'],
    ['step', 'beta', addressOf(fixedB), sesB, 0, 'running'],
    ['step', 'gamma', addressOf(fixedC), undefined, undefined, 'idle'],
  ]);
  assert.equal(dir.resolve(user, addressOf(fixedB)).kind, 'unique');
  assert.equal(dir.resolve(user, addressOf(fixedC)).kind, 'unique');
  assert.equal(dir.resolve(user, addressOf(fixedButler)).kind, 'unique');
  assert.equal(dir.resolve(user, { member: 'gamma', channel }).kind, 'unique');
  assert.deepEqual(dir.list(user), [], 'step and woken sessions are not also listed as ordinary sessions');
});

test('fixed step addresses stay unchanged across rework and a resumed round while the session changes', () => {
  let execution = {
    cell: 'alpha', project: 'demo', wi: 'wi_1', status: 'active', step: 'alpha', round: 2, session: sesA, workspace: ws,
    ledger: owned(),
    members: { agents: openLane.agents, butler: fixedButler, woken: {} as Record<string, { session: string }> },
  };
  const dir = createDirectory(() => ({
    sessions: [{ id: sesA, harness: 'pi', cwd: ws, workspace: ws }, { id: sesB2, harness: 'pi', cwd: ws, workspace: ws }],
    mappings: [{ cell: 'alpha', workspace: ws, projects: ['demo'] }],
    executions: [execution],
  }));
  const channel = ticketChannel('alpha', 'demo', 'wi_1', 1);
  assert.deepEqual(dir.list(user, { channel, role: 'step' }).map(m => [m.member, m.address, m.dispatch?.session]),
    [['alpha', addressOf(fixedA), sesA], ['beta', addressOf(fixedB), undefined], ['gamma', addressOf(fixedC), undefined]]);
  execution = { ...execution, step: 'beta', round: 4, session: sesB2, members: { ...execution.members } };
  assert.deepEqual(dir.list(user, { channel, role: 'step' }).map(m => [m.member, m.address, m.dispatch?.session, m.dispatch?.round]),
    [['alpha', addressOf(fixedA), undefined, undefined], ['beta', addressOf(fixedB), sesB2, 4], ['gamma', addressOf(fixedC), undefined, undefined]]);
});

function fixture(t: TestContext) {
  const state = mkdtempSync(join(tmpdir(), 'mail-fixed-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const current: { alpha?: string; beta?: string; butler?: string } = { alpha: sesA, butler: butlerSes };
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
        return { kind: 'butler', wi: 'wi_1', target: current.butler ? `session:${current.butler}` as const : `butler:red/demo` as const };
      }
      return undefined;
    },
  };
  const start = () => createMailbox({
    state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => scope, members: port, dispatchOf: () => dispatch,
    async deliver() { throw new Error('admitMail expected'); },
    admitMail(input) { calls.push({ address: input.address, id: input.message.id }); return admit(); },
    echoed(input) { echoes.push(input.address); return false; },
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
