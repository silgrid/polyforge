// carries: packages/execution/src/station/routes.ts, packages/execution/src/station/watch.ts, packages/execution/src/station/views.ts, packages/execution/src/station/connect.ts
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { reasonCode } from '@polyforge/contract';
import type { api } from '@polyforge/contract/host';
import { createBus } from '@polyforge/events';
import { butlerAddress, createMailbox } from '@polyforge/messaging';
import { ackLetter, activity, answerOwnerLetter, answerQuestion, formalAnswers, ownerAnswers,
  type Connection, type EngineServices, type MailContext } from '../../src/index.ts';
import { connected } from './connected.ts';

const T = { timeout: 30_000 };
const scope = { hub: 'default', project: 'demo' };

const lane = { project: 'demo', slug: 'demo#1', repos: [], header: { lane: 'lane', steps: [{ id: 'build', run: 'session', brief: 'build.md' }] } } as never;

async function asking(t: TestContext) {
  const claims: string[] = [];
  let clean = false, polls = 0, ending = false, end = () => {};
  let arrive = (_: api.MachineQuery) => {}, take = (_: api.QueryAnswerBody) => {};
  const client = {
    getWorkItem: async (id: string) => ({ id, project: 'demo', slug: 'demo#1', status: 'ready' }),
    async sessionEnd(_wi: string, body: { clean_pause?: boolean }) { clean = body.clean_pause === true; },
    async sessionVerify() { return { matches: true, status: 'paused', clean_pause: clean }; },
    async sessionAttach() {},
    async writeAttrs() {},
    async inbox() {
      if (ending) await sleep(20);
      return new Promise(resolve => {
        polls++;
        arrive = query => resolve({ queries: [query], messages: [] });
        end = () => { ending = true; resolve({ queries: [], messages: [] }); };
        if (ending) end();
      });
    },
    async answerQuery(_id: string, body: api.QueryAnswerBody) { take(body); },
  };
  t.after(() => end());
  let mailbox!: ReturnType<typeof createMailbox>;
  let formal!: ReturnType<typeof formalAnswers>;
  let connection!: Connection;
  const fixture = await connected(t, client, root => {
    formal = formalAnswers({ cellFor: profile => profile === 'default' ? connection : undefined, mailbox: () => mailbox });
    mailbox = createMailbox({ state: join(root, 'mail'), bus: createBus(), projectOf: () => undefined,
      admitMail: () => ({ outcome: 'accepted' }), formalRoute: () => 'execution', ...formal.ports });
    return { mailbox, answerQuestion: (hub: string, id: string, text: string) => answerQuestion(services, hub, id, text) };
  });
  connection = fixture.connection;
  const { root, ticket } = fixture;
  const services = { mailbox, hub: () => connection, replyOwnerAnswer: formal.replyOwnerAnswer } as unknown as EngineServices;
  t.mock.method(connection.starts, 'launch', ({ wi }: { wi: string }) => { claims.push(wi); });
  connection.startQueries();
  /** The answer as AIHub passes it on; what the host refuses it with, if it does. */
  async function remote(question_id: string, answer: string) {
    const before = polls;
    const body = await new Promise<api.QueryAnswerBody>(resolve => {
      take = resolve;
      arrive({ id: 'q_1', kind: 'answer', work_item: 'wi1', question_id, answer });
    });
    await t.waitFor(() => assert.ok(polls > before), { timeout: 10_000 });
    return body.error?.detail;
  }
  async function open(wi: string) {
    await ticket(wi);
    await connection.guard.open(wi, lane, {});
  }
  const park = async (wi: string, question: string, options?: { id: string; label: string; recommended?: boolean }[]) => {
    const { step, round } = connection.guard.get(wi);
    await connection.tools.call({ kind: 'user' }, '/run/decide', { wi, action: 'park', why: 'why', question, options, expect: { step, round } });
    return mailbox.ownerInbox({ unread: true }).at(-1)!;
  };
  const letters = () => mailbox.for({ kind: 'user' }, scope).inbox(butlerAddress(scope)).then(rows => rows.map(({ text }) => text));
  const page = async (id: string, text: string) => answerOwnerLetter(services, scope, (await mailbox.message(scope, id))!, text);
  const answers = (wi: string) => ownerAnswers(join(root, 'data', 'capsules'), wi);
  const ack = (id: string, reply?: string, ctx: MailContext = { kind: 'user', address: 'owner', scope }) =>
    ackLetter({ c: connection, services: services as never, body: { id, ...(reply !== undefined && { reply }) },
      query: new URLSearchParams(), req: { identity: { kind: 'user' } } as never } as never, ctx);
  const wakeOf = async (wi: string) => {
    const parked = await connection.answerTicket(wi, 'not yet', 'tester', undefined) as { wake?: string };
    assert.ok(parked.wake);
    return parked.wake;
  };
  return { connection, mailbox, claims, remote, open, park, letters, page, answers, ack, wakeOf };
}

test('only a question the ticket stops on is reported', T, async t => {
  const { connection, mailbox, open, park } = await asking(t);
  const asked = () => connection.questions().map(({ text }) => text);
  await open('wi1');
  await mailbox.local({ kind: 'agent', address: 'agent:00000000-0000-4000-8000-000000000001@localhost' }).send({ to: 'user:owner@localhost', text: 'a step writes', ref: { wi: 'wi1' }, scope });
  await mailbox.for({ kind: 'butler' }, scope).send(butlerAddress(scope), 'owner', { text: 'while it runs', ref: { wi: 'wi1' } });
  assert.deepEqual(asked(), []);
  const question = await park('wi1', 'A or B?', [{ id: 'b', label: 'B' }, { id: 'a', label: 'A', recommended: true }]);
  assert.deepEqual(connection.questions(), [{ id: question.id, work_item: 'wi1', text: 'A or B?', options: ['A', 'B'] }]);
  await mailbox.ingest({ ...question, id: 'elsewhere', hub: 'other' });
  await mailbox.ingest({ ...question, id: 'failure', source: 'system', notice: true });
  assert.deepEqual(asked(), ['A or B?']);
  await connection.tools.resume('wi1');
  assert.deepEqual(asked(), []);
  await connection.tools.pause('wi1');
  assert.equal(connection.guard.get('wi1').awaiting, 'owner');
  assert.deepEqual(asked(), []);
  assert.equal(activity({} as never, {} as never, () => undefined).questions(), null, 'a host still starting says nothing');
});

test('a remote answer continues the ticket like the page', T, async t => {
  const { connection, open, park, letters, page, remote } = await asking(t);
  for (const [wi, answer] of [['wi1', remote], ['wi2', page]] as const) {
    await open(wi);
    const { id } = await park(wi, 'A or B?');
    assert.equal(await answer(id, 'A'), undefined);
    assert.deepEqual([connection.guard.get(wi).status, connection.questions()], ['active', []]);
    assert.equal(await remote(id, 'A'), undefined, 'the same words again are no refusal');
    assert.match(await remote(id, 'B') ?? '', /已经答过了/);
  }
  assert.deepEqual(await letters(), ['A', 'A']);
});

test('a remote answer to a ticket parked on AIHub claims it again and continues', T, async t => {
  const { connection, claims, open, park, letters, page, remote } = await asking(t);
  for (const [wi, answer] of [['wi1', remote], ['wi2', page]] as const) {
    await open(wi);
    const { id } = await park(wi, 'A or B?');
    connection.claims.forget(wi);
    assert.equal(connection.questions().length, 1);
    assert.notEqual(typeof await answer(id, 'A'), 'string');
    assert.equal(claims.at(-1), wi);
    assert.ok(connection.starts.submission(wi));
    assert.equal(connection.guard.list().some(run => run.wi === wi), false);
  }
  assert.deepEqual([claims, await letters()], [['wi1', 'wi2'], ['A', 'A']]);
});

test('the same remote answer twice is recorded once', T, async t => {
  const { connection, claims, open, park, letters, remote } = await asking(t);
  await open('wi1');
  const { id } = await park('wi1', 'A or B?');
  connection.claims.forget('wi1');
  assert.deepEqual([await remote(id, 'A'), await remote(id, 'A')], [undefined, undefined]);
  assert.deepEqual([claims, await letters()], [['wi1'], ['A']]);
});

test('an unknown question id is refused', T, async t => {
  const { connection, mailbox, open, park, letters, remote } = await asking(t);
  await open('wi1');
  const question = await park('wi1', 'A or B?');
  await mailbox.ingest({ ...question, id: 'elsewhere', hub: 'other' });
  for (const id of ['nothing', '', 'elsewhere']) assert.match(await remote(id, 'A') ?? '', /Unknown question/);
  assert.match(await remote(question.id, '') ?? '', /Invalid message text/);
  assert.deepEqual([connection.guard.get('wi1').status, await letters()], ['needs_owner', []]);
});

test('a remote answer to an earlier question is refused once the ticket asks another', T, async t => {
  const { connection, mailbox, claims, open, park, letters, remote } = await asking(t);
  for (const [wi, released] of [['wi1', false], ['wi2', true]] as const) {
    await open(wi);
    const { id } = await park(wi, 'A or B?');
    if (released) connection.claims.forget(wi);
    const later = await mailbox.for({ kind: 'butler' }, scope).send(butlerAddress(scope), 'owner', { text: 'is the disk clean?', ref: { wi } });
    assert.match(await remote(id, 'A') ?? '', /something else since/);
    assert.deepEqual([connection.guard.get(wi).status, connection.questions().map(row => row.id)], ['needs_owner', [later.id]]);
    assert.equal(await remote(later.id, 'yes'), undefined);
  }
  assert.deepEqual([claims, await letters()], [['wi2'], ['yes', 'yes']]);
});

test('a ticket id is no question id', T, async t => {
  const { connection, claims, open, letters, remote } = await asking(t);
  await open('wi1');
  await connection.tools.pause('wi1');
  for (const id of ['wi1', 'wi_draft']) assert.match(await remote(id, '放行') ?? '', /Unknown question/);
  assert.deepEqual([connection.guard.get('wi1').status, claims, await letters()], ['needs_owner', [], []]);
});

test('a command-line ack and a ticket answer arriving together record one answer in either order', T, async t => {
  const { connection, ack, open, park, answers, wakeOf } = await asking(t);
  const ctx: MailContext = { kind: 'user', address: 'owner', scope };
  let n = 0;
  for (const first of ['letter', 'ticket'] as const) {
    const wi = `wi${++n}`;
    await open(wi);
    const question = await park(wi, 'A or B?');
    const wake = await wakeOf(wi);
    let outcomes: PromiseSettledResult<unknown>[];
    if (first === 'letter') {
      const letter = ack(question.id, '甲', ctx);
      await Promise.resolve();
      outcomes = await Promise.allSettled([letter, connection.answerTicket(wi, '乙', 'tester', wake)]);
    } else {
      const ticket = connection.answerTicket(wi, '乙', 'tester', wake);
      outcomes = await Promise.allSettled([ack(question.id, '甲', ctx), ticket]);
    }
    const failed = outcomes.filter((row): row is PromiseRejectedResult => row.status === 'rejected');
    assert.equal(outcomes.length - failed.length, 1, first);
    assert.equal(failed.length, 1, first);
    assert.equal((failed[0]!.reason as { httpStatus?: number }).httpStatus, 409, first);
    assert.equal(reasonCode(failed[0]!.reason), 'answered', first);
    assert.deepEqual(answers(wi).map(row => row.text), [first === 'letter' ? '甲' : '乙'], first);
  }
});

test('a butler ack cannot read or answer an owner question but can ack its own letter', T, async t => {
  const { mailbox, ack, open, park, answers } = await asking(t);
  await open('wi1');
  const question = await park('wi1', 'A or B?');
  await assert.rejects(
    ack(question.id, '甲', { kind: 'butler', address: 'owner', scope }),
    { code: 'AUTH-403' },
  );
  assert.equal((await mailbox.message(scope, question.id))?.read, false);
  assert.deepEqual(answers('wi1'), []);
  const letter = await mailbox.for({ kind: 'user' }, scope).send('owner', butlerAddress(scope), {
    text: '给管家的信',
    ref: { wi: 'wi1' },
  });
  await ack(letter.id, undefined, { kind: 'butler', address: butlerAddress(scope), scope });
  assert.equal((await mailbox.message(scope, letter.id))?.read, true);
});

test('either the command-line ack or the ticket answer alone records one answer', T, async t => {
  const { connection, ack, open, park, answers, wakeOf } = await asking(t);
  for (const [wi, how] of [['wi1', 'ack'], ['wi2', 'ticket']] as const) {
    await open(wi);
    const question = await park(wi, 'A or B?');
    if (how === 'ack') await ack(question.id, '甲');
    else await connection.answerTicket(wi, '乙', 'tester', await wakeOf(wi));
    assert.deepEqual([connection.guard.get(wi).status, answers(wi).map(row => row.text)], ['active', [how === 'ack' ? '甲' : '乙']]);
  }
});

test('a command-line ack on a parked ticket leaves it parked', T, async t => {
  const { connection, ack, open, park, answers } = await asking(t);
  await open('wi1');
  const question = await park('wi1', 'A or B?');
  connection.claims.forget('wi1');
  await ack(question.id, '甲');
  assert.deepEqual([connection.guard.get('wi1').status, answers('wi1').map(row => row.text)], ['needs_owner', ['甲']]);
});

test('marking a question read while a ticket answer is on its way is not refused', T, async t => {
  const { connection, ack, open, park, answers, wakeOf } = await asking(t);
  for (const [wi, alreadyRead] of [['wi1', false], ['wi2', true]] as const) {
    await open(wi);
    const question = await park(wi, 'A or B?');
    if (alreadyRead) await ack(question.id);
    const wake = await wakeOf(wi);
    const ticket = connection.answerTicket(wi, '乙', 'tester', wake);
    const [markRead, answered] = await Promise.allSettled([ack(question.id), ticket]);
    assert.equal(answered.status, 'fulfilled', wi);
    assert.equal(markRead.status, 'fulfilled', wi);
    assert.deepEqual(answers(wi).map(row => row.text), ['乙'], wi);
  }
});

test('a command-line ack and a ticket answer racing on a parked ticket keep every accepted sentence', T, async t => {
  const { connection, ack, open, park, answers, wakeOf, letters } = await asking(t);
  let n = 0;
  for (const first of ['letter', 'ticket'] as const) {
    const wi = `wi${++n}`;
    await open(wi);
    const question = await park(wi, 'A or B?');
    const wake = await wakeOf(wi);
    connection.claims.forget(wi);
    const before = (await letters()).length;
    let outcomes: PromiseSettledResult<unknown>[];
    if (first === 'letter') {
      const letter = ack(question.id, '甲');
      await Promise.resolve();
      outcomes = await Promise.allSettled([letter, connection.answerTicket(wi, '乙', 'tester', wake)]);
    } else {
      const ticket = connection.answerTicket(wi, '乙', 'tester', wake);
      outcomes = await Promise.allSettled([ack(question.id, '甲'), ticket]);
    }
    assert.equal(outcomes[1].status, 'fulfilled', first);
    if (outcomes[0].status === 'rejected') {
      assert.equal((outcomes[0].reason as { httpStatus?: number }).httpStatus, 409, first);
      assert.equal(reasonCode(outcomes[0].reason), 'answered', first);
    }
    const kept = new Set([...answers(wi).map(row => row.text), ...(await letters()).slice(before)]);
    if (outcomes[0].status === 'fulfilled') assert.equal(kept.has('甲'), true, `${first} first: the ack was told ok but 甲 is nowhere`);
    if (outcomes[1].status === 'fulfilled') assert.equal(kept.has('乙'), true, `${first} first: the answer was told ok but 乙 is nowhere`);
  }
});
