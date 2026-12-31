// carries: packages/messaging/src/progress.ts packages/messaging/src/post-office.ts packages/messaging/src/mailbox/outbox.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { stoppedLetterPrefix } from '@polyforge/contract';
import { AihubError } from '@polyforge/hub';
import { createMailbox, deliveryText, type LocalAddress, type Message } from '@polyforge/messaging';
import { createAgentIndex, createHandBack, createPostOffice, createProgress, localSessionContext, localStatus, type SessionNow } from '@polyforge/messaging/host';
import { FakeAihub } from '../../../test/fixtures/fake-aihub.ts';

const [A, B] = ['1faf1898-ea66-41bb-8a09-6fa48381bdee', '2faf1898-ea66-41bb-8a09-6fa48381bdee'];

/** A host with one session, which is busy from each letter it takes until `settle`. */
function host(t: TestContext, own: string, isPublic: boolean) {
  const state = mkdtempSync(join(tmpdir(), 'letter-stopped-')), got: Message[] = [], said: { opener: string; text: string }[] = [];
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const now: SessionNow = { running: false, awaiting: false, background: [], away: false, closed: false, gone: false, stopped: false, answers: () => said };
  const session = (id: string) => id === own ? now : undefined, box = `session:${own}` as LocalAddress;
  const mailbox: ReturnType<typeof createMailbox> = createMailbox({ state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => undefined,
    agent: id => id === own ? { name: id.slice(0, 1) } : undefined,
    admitMail({ message }) {
      if (now.running) return { outcome: 'deferred', reason: 'busy', wait: false };
      Object.assign(now, { running: true, opener: message.id });
      got.push(message);
      row({ type: 'message_end', message: { role: 'user', requestId: message.id } });
      return { outcome: 'accepted' };
    } });
  const office = createPostOffice({ state, mailbox, log() {}, butler: () => undefined,
    agents: () => [{ id: own, projects: ['demo'], ...(isPublic && { public: true }), harness: 'claude', last_active_at: '2026-12-29T00:00:00Z' }] });
  const progress = createProgress({ state, mailbox: () => mailbox, office: () => office, session, isPublic: () => isPublic, passesOn: () => false, registered: () => true });
  const handBack = createHandBack({ log() {}, mailbox: () => mailbox, session, letters: () => progress, takesOver: () => false });
  function row(event: Record<string, unknown>) {
    mailbox.sessionRow(own, event);
    progress.row(own, event);
    handBack.row(own, event);
  }
  const actor = { kind: 'agent', address: box } as const;
  return { mailbox, office, progress, got, actor,
    say(text: string) { said.push({ opener: now.opener!, text }); row({ type: 'message_end', message: { role: 'assistant' } }); },
    async settle(background: string[] = []) { Object.assign(now, { running: false, background }); row({ type: 'agent_settled' }); await mailbox.flush(box); },
    rounds: () => createAgentIndex({ mailbox, office, progress, drafts: { list: () => [], messages: () => undefined }, session: () => ({}), ticket: () => undefined })
      .list({ pending: 9, away: 9, local: 9, done: 9 }, true),
    status: (id: string) => localStatus({ mailbox, office, progress, directory: undefined! }, localSessionContext(own), id) };
}

function pair(t: TestContext, isPublic = true) {
  const hub = new FakeAihub();
  hub.machines.set('m-one', 'usr_1').set('m-two', 'usr_2');
  hub.projects.set('demo', ['usr_1', 'usr_2']);
  const one = host(t, A, true), two = host(t, B, isPublic);
  one.office.attach('red', hub.line('m-one'));
  two.office.attach('red', hub.line('m-two'));
  t.after(() => { one.office.detach('red'); two.office.detach('red'); });
  /** One poll of each host, once what they wrote is sent. */
  async function turn(change: (mail: { created_at: string }) => void = () => {}) {
    for (const [side, machine] of [[one, 'm-one'], [two, 'm-two']] as const) {
      await side.office.sync('red');
      const inbox = hub.inbox(machine);
      inbox.messages?.forEach(change);
      await side.office.receive('red', inbox);
      await delay(5);
    }
  }
  const write = async (text: string) => {
    await turn();
    const { id } = await one.office.send(one.actor, { to: `agent:${B}@aihub`, text });
    return id;
  };
  return { hub, one, two, turn, write };
}

test('another host is told once, and nobody writes back', async t => {
  const { hub, one, two, turn, write } = pair(t), first = await write('看一下登录');
  await turn();
  assert.deepEqual(two.progress.letters('red').map(({ id, state }) => [id, state]), [[first, 'working']]);
  two.say('看完了。\n\n没问题。');
  assert.equal(two.progress.letters('red')[0]!.said, '没问题。');
  await two.settle();
  assert.deepEqual(two.progress.letters('red'), []);
  await turn();
  await turn();
  const stopped = `${stoppedLetterPrefix}${first.slice('msg_'.length)}`;
  assert.deepEqual(hub.letters.map(row => row.id), [first, stopped]);
  assert.deepEqual(one.got.map(row => [row.id, row.source, row.aihub, row.forMate]), [[stopped, 'system', undefined, true]]);
  assert.equal(one.mailbox.wordOf(A, stopped), 'mate');
  const words = deliveryText(one.got[0]!);
  assert.match(words, /你写的信「看一下登录」对方没有回：它做完了这一轮，没有写回信。\n它最后说：「没问题。」/);
  assert.ok(!words.includes('Reply with id'), words);

  hub.progress.set(stopped, { id: stopped, state: 'busy', since: '2026-12-29T00:00:00Z' });
  assert.deepEqual((await one.rounds()).groups.away!.rows.map(row => [row.state, row.progress]), [['stopped', { state: 'busy', since: '2026-12-29T00:00:00Z' }]]);
  const { answer, progress } = await one.status(first);
  assert.deepEqual([answer, progress], ['stopped', { state: 'busy', since: '2026-12-29T00:00:00Z' }]);

  one.say('知道了。');
  await one.settle();
  for (let i = 0; i < 3; i++) await turn();
  assert.deepEqual([hub.letters.length, two.got.length], [2, 1]);

  await one.office.reply(one.actor, first, { text: '再看注册' });
  await turn();
  assert.equal(two.progress.letters('red').length, 1, 'a further letter is waited for anew');
});

test('an answer counts whatever the clocks say', async t => {
  const { hub, two, turn, write } = pair(t), later = (mail: { created_at: string }) => { mail.created_at = new Date(Date.now() + 5 * 60_000).toISOString(); };
  await write('一');
  await turn(later);
  assert.equal(two.got.length, 1);
  await two.office.send(two.actor, { to: `agent:${A}@aihub`, text: '好了' });
  await two.settle();
  await turn();
  assert.deepEqual(hub.letters.map(row => row.text), ['一', '好了']);
});

test('a private session tells a teammate nothing', async t => {
  const { hub, one, two, turn, write } = pair(t, false);
  await write('一');
  await turn();
  assert.equal(two.got.length, 1);
  assert.deepEqual(two.progress.letters('red'), []);
  await two.settle();
  await turn();
  assert.deepEqual([hub.letters.length, one.got.length], [1, 0]);

  hub.machines.set('m-one', 'usr_2');
  await write('自己的另一台');
  await turn();
  assert.equal(two.progress.letters('red').length, 1, "the user's own letter is another matter");
  await two.settle();
  await turn();
  assert.equal(one.got.length, 1);
  assert.equal(one.got[0]!.forMate, undefined);
  assert.equal(one.mailbox.wordOf(A, one.got[0]!.id), 'none');
});

test('a refused notice does not bother the reader', async t => {
  const { hub, one, two, turn, write } = pair(t);
  await write('一');
  await turn();
  hub.refuse = () => new AihubError('CORE-409', 'the matter is done');
  await two.settle();
  for (let i = 0; i < 2; i++) await turn();
  assert.equal(hub.posts.filter(post => post.id.startsWith(stoppedLetterPrefix)).length, 1, 'it was tried, and once');
  assert.deepEqual([one.got.length, two.got.length], [0, 1]);
  assert.deepEqual(two.mailbox.lettersIn(`session:${B}`).filter(row => row.source === 'system'), []);
});

test('a real answer still arrives', async t => {
  const { one, two, turn, write } = pair(t), first = await write('一');
  await turn();
  await two.settle();
  await turn();
  await one.settle();
  await two.office.reply(two.actor, first, { text: '主人同意了，已经改好' });
  await turn();
  await turn();
  assert.deepEqual(one.got.map(row => row.source), ['system', 'agent']);
  assert.equal(one.got[1]!.text, '主人同意了，已经改好');
  await one.settle();
  await turn();
  assert.equal(two.got.length, 1, 'who asked owes no answer to the answer');
  assert.equal((await one.status(first)).answer, 'answered');
  assert.deepEqual((await one.rounds()).groups.away!.rows.map(row => row.state), ['answered']);
});

test('a further letter takes the place of the one before in its matter alone', async t => {
  const { hub, one, two, turn, write } = pair(t), first = await write('一');
  await turn();
  await two.settle(['b1']);
  const { id: further } = await one.office.reply(one.actor, first, { text: '二' });
  await turn();
  assert.deepEqual(two.progress.letters('red').map(({ id }) => id), [further]);
  await turn();
  assert.deepEqual(hub.letters.map(row => row.text), ['一', '二']);

  await two.settle(['b1', 'b2']);
  const other = await write('三');
  await turn();
  assert.deepEqual(two.progress.letters('red').map(({ id }) => id), [other]);
  await turn();
  assert.match(hub.letters.at(-1)!.text, /你写的信「二」对方没有回：它转去做别的事了/);
});

test('an older letter to the writer and a refused answer are no answer', async t => {
  const { hub, two, turn, write } = pair(t), notices = () => hub.letters.filter(({ id }) => id.startsWith(stoppedLetterPrefix)).length;
  await turn();
  await two.office.send(two.actor, { to: `agent:${A}@aihub`, text: '以前的事' });
  await turn();
  await write('一');
  await turn();
  await two.settle();
  await turn();
  assert.equal(notices(), 1);

  const next = await write('二');
  await turn();
  hub.refuse = ({ text }) => text === '好了' ? new AihubError('CORE-409', 'no') : undefined;
  await assert.rejects(two.office.reply(two.actor, next, { text: '好了' }));
  await two.settle();
  await turn();
  assert.equal(notices(), 2);
});

test('a session that stops while AIHub is away tells it later', async t => {
  const { hub, two, turn, write } = pair(t), first = await write('一');
  await turn();
  two.office.detach('red');
  await two.settle();
  assert.deepEqual(hub.letters.map(({ id }) => id), [first]);
  two.office.attach('red', hub.line('m-two'));
  await turn();
  assert.equal(hub.letters.length, 2);
});

test('an AIHub hears of its own letters alone', async t => {
  const { two, turn, write } = pair(t), first = await write('一');
  await turn();
  two.mailbox.accept({ ...two.got[0]!, id: 'msg_blue', aihub: 'blue', conversation: 'conv_blue' });
  const told = (profile: string) => two.progress.letters(profile).map(({ id }) => id);
  assert.deepEqual([told('red'), told('blue')], [[first], ['msg_blue']]);
  await two.settle();
  assert.deepEqual([told('red'), told('blue')], [[], ['msg_blue']]);
});

test('a task of a step is open from the moment it is saved until it is answered, by the agent or for it', async t => {
  const state = mkdtempSync(join(tmpdir(), 'step-tasks-')), [step, child] = [`session:${A}`, `session:${B}`] as LocalAddress[];
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const dispatch = { session: A, step: 'write', round: 1 };
  let busy = false, mine = true;
  const now: SessionNow = { running: false, awaiting: false, background: [], away: false, closed: false, gone: false, stopped: false, answers: () => [] };
  const mailbox: ReturnType<typeof createMailbox> = createMailbox({ state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => undefined, dispatchOf: id => id === A ? dispatch : undefined,
    agent: id => id === B ? { name: 'B', startedBy: A } : undefined,
    admitMail({ message }) {
      if (busy) return { outcome: 'deferred', reason: 'busy', wait: false };
      mailbox.sessionRow(B, { type: 'message_end', message: { role: 'user', requestId: message.id } });
      return { outcome: 'accepted' };
    },
    async inTurn(_, save) { if (!mine) throw new Error('not its turn'); return save(); } });
  const handBack = createHandBack({ log() {}, mailbox: () => mailbox, session: id => id === B ? now : undefined, letters: () => ({ failed() {}, over() {} }), takesOver: () => false });
  const send = (text: string) => mailbox.local({ kind: 'step', address: step, dispatch }).send({ to: child!, text });
  const said = () => mailbox.lettersIn(step!).map(({ text, read }) => [text, read]);

  assert.equal(handBack.open(B).length > 0, false);
  await send('one');
  assert.equal(handBack.open(B).length > 0, true);
  handBack.attempt(B);
  await delay(5);
  assert.deepEqual([handBack.open(B).length > 0, said()], [false, [['做完了，没有写结论。', false]]]);
  busy = true;
  await send('two');
  await send('three');
  assert.equal(handBack.open(B).length > 0, true);
  await assert.rejects(handBack.ends(B, async () => { throw new Error('still busy'); }, '会话已归档，没做完。'), /still busy/);
  assert.deepEqual([handBack.open(B).length > 0, said().length, mailbox.pending([child!]).length], [true, 1, 2]);
  await handBack.ends(B, async () => {}, '会话已归档，没做完。');
  assert.deepEqual([handBack.open(B).length > 0, said().length, mailbox.pending([child!])], [false, 2, []]);
  assert.match(String(said()[1]![0]), /第 1 件：会话已归档，没做完。[\s\S]*第 2 件：会话已归档，没做完。/);
  await handBack.ends(B, async () => {});
  assert.equal(said().length, 2);
  mine = false;
  await assert.rejects(send('four'), /not its turn/);
  assert.equal(handBack.open(B).length > 0, false);
});
