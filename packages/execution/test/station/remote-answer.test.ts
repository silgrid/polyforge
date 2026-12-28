// carries: packages/execution/src/station/routes.ts, packages/execution/src/station/watch.ts, packages/execution/src/station/views.ts, packages/execution/src/station/connect.ts
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { api } from '@polyforge/contract/host';
import { createBus } from '@polyforge/events';
import { butlerAddress, createMailbox } from '@polyforge/messaging';
import { activity, answerOwnerLetter, answerQuestion, type EngineServices } from '../../src/index.ts';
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
  const { connection, ticket } = await connected(t, client, root => {
    mailbox = createMailbox({ state: join(root, 'mail'), bus: createBus(), projectOf: () => undefined, admitMail: () => ({ outcome: 'accepted' }) });
    return { mailbox, answerQuestion: (hub: string, id: string, text: string) => answerQuestion(services, hub, id, text) };
  });
  const services = { mailbox, hub: () => connection } as unknown as EngineServices;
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
  return { connection, mailbox, claims, remote, open, park, letters, page };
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
    assert.match(await remote(id, 'B') ?? '', /already acknowledged/);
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
