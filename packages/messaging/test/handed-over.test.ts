// carries: packages/messaging/src/mailbox/index.ts packages/messaging/src/mailbox/rounds.ts packages/messaging/src/mailbox/outbox.ts packages/messaging/src/post-office.ts packages/messaging/src/agent-index.ts packages/messaging/src/local-mail.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createMailbox } from '@polyforge/messaging';
import { createAgentIndex, createPostOffice, createProgress, localSessionContext, localStatus, type SessionNow } from '@polyforge/messaging/host';
import { FakeAihub } from '../../../test/fixtures/fake-aihub.ts';

const [old, next, last, mate] = ['1', '2', '3', '4'].map(n => `${n}faf1898-ea66-41bb-8a09-6fa48381bdee`) as [string, string, string, string];
const actor = (id: string) => ({ kind: 'agent' as const, address: `session:${id}` as const });

type Session = { name: string; archived?: boolean; handedTo?: string };

/** A host whose sessions take every letter at once, but for those in `busy`. */
function host(t: TestContext, named: Record<string, string>) {
  const state = mkdtempSync(join(tmpdir(), 'handed-over-')), got: string[] = [], busy = new Set<string>();
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const sessions = new Map<string, Session>(Object.entries(named).map(([id, name]) => [id, { name }]));
  const heir = (id: string): string => { const to = sessions.get(id)?.handedTo; return to ? heir(to) : id; };
  const mailbox: ReturnType<typeof createMailbox> = createMailbox({ state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => ({ hub: 'red', project: 'demo' }), heir,
    agent(id) { const row = sessions.get(id); return row && { name: row.name, ...(row.archived && { gone: true }) }; },
    admitMail({ address, message }) {
      const id = address.slice('session:'.length);
      if (busy.has(id)) return { outcome: 'deferred', reason: 'busy', wait: false };
      if (sessions.get(id)!.archived) return { outcome: 'failed', reason: 'session-archived' };
      got.push(`${sessions.get(id)!.name}: ${message.text}`);
      mailbox.sessionRow(id, { type: 'message_end', message: { role: 'user', requestId: message.id } });
      return { outcome: 'accepted' };
    } });
  const office = createPostOffice({ state, mailbox, log() {}, butler: () => undefined,
    agents: () => [...sessions].filter(([id]) => !sessions.get(heir(id))!.archived)
      .map(([id, { name }]) => ({ id, projects: ['demo'], name, public: true, harness: 'claude', last_active_at: '2026-12-29T00:00:00Z' })) });
  t.after(() => office.detach('red'));
  const idle: SessionNow = { running: false, awaiting: false, background: [], away: false, closed: false, gone: false, stopped: false, answers: () => [] };
  const progress = createProgress({ state, mailbox: () => mailbox, office: () => office, session: () => idle, isPublic: () => true, registered: () => true, passesOn: () => false });
  const index = createAgentIndex({ mailbox, office, progress, drafts: { list: () => [], messages: () => undefined }, session: id => sessions.get(id), ticket: () => undefined });
  return { mailbox, office, got, busy, sessions,
    at: (id: string) => mailbox.local(actor(id)),
    handOver(from: string, to: string) {
      Object.assign(sessions.get(from)!, { archived: true, handedTo: to });
      return mailbox.flush(`session:${from}`);
    },
    rows: async (group: 'away' | 'local' | 'done') => (await index.list({ pending: 9, away: 9, local: 9, done: 9 }, true)).groups[group]!.rows,
    status: (id: string, letter: string) => localStatus({ mailbox, office, progress, directory: undefined! }, localSessionContext(id), letter) };
}

function pair(t: TestContext) {
  const hub = new FakeAihub();
  hub.machines.set('m-one', 'usr_1').set('m-two', 'usr_2');
  hub.projects.set('demo', ['usr_1', 'usr_2']);
  const one = host(t, { [old]: '旧的', [next]: '新的', [last]: '最新的' }), two = host(t, { [mate]: '队友' });
  one.office.attach('red', hub.line('m-one'));
  two.office.attach('red', hub.line('m-two'));
  async function turn() {
    for (const [side, machine] of [[one, 'm-one'], [two, 'm-two'], [one, 'm-one'], [two, 'm-two']] as const) {
      await side.office.sync('red');
      await side.office.receive('red', hub.inbox(machine));
    }
  }
  return { hub, one, two, turn };
}

test('answers to old letters reach the new one, which answers what the old one got', async t => {
  const { at, got, handOver, mailbox } = host(t, { [old]: '旧的', [next]: '新的', [last]: '最新的', [mate]: '同伴' });
  const own = await at(old).send({ to: `session:${mate}`, text: '帮我查一下' }), asked = await at(mate).send({ to: `session:${old}`, text: '接口改了吗' });
  await handOver(old, next);
  await at(mate).reply(own.id, { text: '查好了' });
  await at(next).reply(asked.id, { text: '改了' });
  await handOver(next, last);
  await at(last).reply(own.id, { text: '再查一处' });
  await at(mate).reply(asked.id, { text: '好的' });
  assert.deepEqual(got, ['同伴: 帮我查一下', '旧的: 接口改了吗', '新的: 查好了', '同伴: 改了', '同伴: 再查一处', '最新的: 好的']);
  assert.deepEqual(mailbox.rounds().map(({ from, to, state }) => [from.name, to.name, from.gone ?? to.gone, state]).sort(),
    [['最新的', '同伴', undefined, 'waiting'], ['同伴', '最新的', undefined, 'waiting']].sort());
});

test('a teammate on another host reaches the new one', async t => {
  const { hub, one, two, turn } = pair(t);
  await turn();
  const asked = await two.office.send(actor(mate), { to: `agent:${old}@aihub`, text: '接口改了吗' });
  await turn();
  await one.handOver(old, next);
  await two.office.send(actor(mate), { to: `agent:${old}@aihub`, text: '还在吗' });
  await turn();
  await one.office.reply(actor(next), asked.id, { text: '改了' });
  await turn();
  await two.office.reply(actor(mate), asked.id, { text: '谢谢' });
  await turn();
  assert.deepEqual([one.got, two.got], [['旧的: 接口改了吗', '新的: 还在吗', '新的: 谢谢'], ['队友: 改了']]);
  assert.deepEqual(hub.receipts.filter(({ outcome }) => outcome === 'agent_gone'), []);
});

test('a letter the new one is archived before reading goes back to AIHub from the address it came for', async t => {
  const { hub, one, two, turn } = pair(t);
  await turn();
  one.busy.add(old).add(next).add(last);
  await two.office.send(actor(mate), { to: `agent:${old}@aihub`, text: '交接以前来的' });
  await turn();
  await one.handOver(old, next);
  await two.office.send(actor(mate), { to: `agent:${old}@aihub`, text: '交接以后来的' });
  await turn();
  await one.handOver(next, last);
  one.sessions.get(last)!.archived = true;
  await turn();
  assert.deepEqual(hub.receipts.filter(({ outcome }) => outcome === 'agent_gone').map(({ agent }) => agent), [`agent:${old}`, `agent:${old}`]);
});

test('after a handover is undone the old one gets the letters of teammates again, the one that waited then too', async t => {
  const { one, two, turn } = pair(t);
  await turn();
  one.busy.add(old).add(next);
  await two.office.send(actor(mate), { to: `agent:${old}@aihub`, text: '交接以前来的' });
  await turn();
  await one.handOver(old, next);
  await two.office.send(actor(mate), { to: `agent:${old}@aihub`, text: '交接以后来的' });
  await turn();
  one.sessions.get(next)!.archived = true;
  Object.assign(one.sessions.get(old)!, { archived: undefined, handedTo: undefined });
  one.busy.clear();
  await turn();
  await turn();
  assert.deepEqual(one.got.sort(), ['旧的: 交接以前来的', '旧的: 交接以后来的'].sort());
});

test('a further letter of a matter the new one answered in comes back once the new one is', async t => {
  const { one, two, turn } = pair(t);
  await turn();
  const first = await two.office.send(actor(mate), { to: `agent:${old}@aihub`, text: '第一封' });
  await turn();
  await one.handOver(old, next);
  one.busy.add(next);
  await two.office.reply(actor(mate), first.id, { text: '第二封' });
  await turn();
  await one.office.reply(actor(next), first.id, { text: '回第一封' });
  await turn();
  one.sessions.get(next)!.archived = true;
  await turn();
  one.sessions.get(next)!.archived = undefined;
  one.busy.clear();
  await turn();
  assert.deepEqual(one.got, ['旧的: 第一封', '新的: 第二封']);
});

test('a matter marked done stays done when its letter moves', async t => {
  const { at, busy, handOver, mailbox } = host(t, { [old]: '旧的', [next]: '新的', [mate]: '同伴' });
  busy.add(old).add(next);
  const { id } = await at(mate).send({ to: `session:${old}`, text: '不用看了' });
  await at(mate).done(id);
  await handOver(old, next);
  assert.equal(mailbox.round(id)!.round.state, 'done');
});

test('the new one marks a matter of the old one done', async t => {
  const { one, two, turn } = pair(t), here = await one.at(old).send({ to: `session:${last}`, text: '本机的事' });
  await turn();
  const there = await one.office.send(actor(old), { to: `agent:${mate}@aihub`, text: '那边的事' });
  await turn();
  await one.handOver(old, next);
  await two.office.reply(actor(mate), there.id, { text: '好了' });
  await turn();
  await one.office.done(actor(next), here.id);
  await one.office.done(actor(next), there.id);
  assert.deepEqual((await one.rows('done')).map(({ title, from }) => [title, from.session]).sort(), [['本机的事', next], ['那边的事', next]]);
  await assert.rejects(one.at(last).done(here.id), /只有发起这件事的会话/);
});

test('the letters the old one waits for show in the new one', async t => {
  const { one, turn } = pair(t);
  await turn();
  one.busy.add(last);
  await one.at(old).send({ to: `session:${last}`, text: '本机的事' });
  await one.office.send(actor(old), { to: `agent:${mate}@aihub`, text: '那边的事' });
  await turn();
  await one.handOver(old, next);
  for (const group of ['local', 'away'] as const) {
    assert.deepEqual((await one.rows(group)).map(({ state, from }) => [state, from.name, from.session]), [['waiting', '新的', next]], group);
  }
  assert.equal((await one.rows('local'))[0]!.progress!.state, 'queued');
});

test('the new one may ask the state of an old letter', async t => {
  const { one, two, turn } = pair(t);
  await turn();
  one.busy.add(last);
  const here = await one.at(old).send({ to: `session:${last}`, text: '本机的事' });
  const there = await one.office.send(actor(old), { to: `agent:${mate}@aihub`, text: '那边的事' });
  await turn();
  await two.office.reply(actor(mate), there.id, { text: '好了' });
  await turn();
  await one.handOver(old, next);
  assert.deepEqual([(await one.status(next, here.id)).progress!.state, (await one.status(next, there.id)).answer], ['queued', 'answered']);
  await assert.rejects(one.status(last, there.id), /not found/i);
});

test('a letter that waits in the box of the new one is not called delivered', async t => {
  const { at, busy, handOver, status, mailbox, sessions } = host(t, { [old]: '旧的', [next]: '新的', [mate]: '同伴' });
  const asked = await at(old).send({ to: `session:${mate}`, text: '帮我查一下' });
  busy.add(old).add(next);
  await at(mate).reply(asked.id, { text: '查好了' });
  const { id } = await at(mate).send({ to: `session:${old}`, text: '排着的' });
  await handOver(old, next);
  const { state, read, progress } = await status(mate, id);
  assert.deepEqual([state, read, progress!.state], ['pending', false, 'queued']);
  sessions.get(next)!.archived = true;
  assert.equal(mailbox.round(asked.id)!.round.state, 'pending', 'an answer nobody read');
});
