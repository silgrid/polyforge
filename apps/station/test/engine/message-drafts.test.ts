// carries: packages/messaging/src/drafts.ts apps/station/src/services.ts
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter } from '@polyforge/session/service';
import { owner, stationServices } from '../../src/services.ts';

const timeout = 30_000;

/** Sessions of the real session service whose replies end when the test says so. */
async function station(t: TestContext) {
  const state = await mkdtemp(join(tmpdir(), 'station-drafts-'));
  const prompts: string[] = [], settle = new Map<string, () => void>();
  let refuse: Error | undefined;
  const adapter: Adapter = { available: async () => true, async start({ id, onEvent, onExit }) {
    settle.set(id, () => onEvent({ type: 'agent_settled' }));
    if (refuse) throw refuse;
    return {
      async prompt(text) {
        prompts.push(text);
        onEvent({ type: 'agent_start' });
        onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
      },
      async deliver() { assert.fail('a draft is never put into a running reply'); }, async abort() {}, close() { onExit(); },
    };
  } };
  const services = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } }, undefined, () => {});
  const { sessions, drafts } = services;
  t.after(async () => {
    for (const id of sessions.hosts.keys()) await sessions.stop(owner, { id });
    await rm(state, { recursive: true, force: true });
  });
  const told: string[] = [];
  services.bus.subscribe(['drafts'], null, event => { if (!('reset' in event)) told.push((event.data as { state: string }).state); });
  const create = async () => (await sessions.ensure(owner, { harness: 'pi', cwd: state })).sessionId;
  const start = (session: string, conversation = 'conv_1') => drafts.start({ profile: 'default', conversation, group: false, name: '张三',
    messages: [{ id: 'msg_1', from: '张三', text: '周五能发吗？' }], session });
  const until = async (held: () => boolean, what: string) => {
    for (const end = Date.now() + 20_000; !held(); await delay(10)) assert.ok(Date.now() < end, what);
  };
  const stateOf = (id: string) => drafts.list().find(row => row.id === id)!.state;
  return { services, sessions, drafts, prompts, told, create, start, until, stateOf, end: (id: string) => settle.get(id)!(),
    failStarts: (error: Error) => { refuse = error; } };
}

test('the question enters a session that is not running as its owner\'s message under the draft\'s number; the end of that reply is seen', { timeout }, async t => {
  const { sessions, prompts, told, create, start, until, stateOf, end } = await station(t);
  const id = await create(), draft = start(id);
  await until(() => prompts.length === 1, 'the question reaches the session');
  const rows = () => sessions.history(owner, { id }).rows.flatMap(row => row.kind === 'message' ? [row.message as { role: string; requestId?: string }] : []);
  await until(() => rows().length === 1, 'the question is in the history');
  assert.deepEqual([rows()[0]!.role, rows()[0]!.requestId], ['user', draft.id]);
  assert.equal(stateOf(draft.id), 'working');
  end(id);
  await until(() => stateOf(draft.id) === 'unwritten', 'the ended reply is seen');
  assert.deepEqual(told, ['working', 'unwritten']);
});

test('a busy session takes the question once its reply ends, unless the chat was handed over again meanwhile', { timeout }, async t => {
  const { sessions, prompts, create, start, until, stateOf, end } = await station(t);
  const id = await create();
  sessions.hostFor(sessions.store.sessions.get(id)!);
  const running = sessions.turn(owner, { id, text: '先做这个' });
  await until(() => prompts.length === 1, 'the session is busy');
  const dropped = start(id), kept = start(id, 'conv_2'), again = start(id);
  assert.deepEqual([dropped, kept, again].map(row => stateOf(row.id)), ['done', 'working', 'working']);
  end(id);
  await running;
  await until(() => prompts.length === 2, 'the next question is asked');
  assert.ok(prompts[1]!.includes(kept.id));
  end(id);
  await until(() => prompts.length === 3, 'the last question is asked');
  assert.ok(prompts[2]!.includes(again.id));
  assert.equal(stateOf(kept.id), 'unwritten');
  end(id);
  await until(() => stateOf(again.id) === 'unwritten', 'the last reply ended');
  assert.equal(prompts.length, 3);
});

test('a session that is deleted or does not start leaves its draft not written', { timeout }, async t => {
  const { sessions, prompts, create, start, until, stateOf, failStarts } = await station(t);
  const gone = await create(), draft = start(gone);
  await until(() => prompts.length === 1, 'the question reaches the session');
  await sessions.erase(owner, { id: gone, removeWorktrees: false });
  assert.equal(stateOf(draft.id), 'unwritten');
  failStarts(new Error('no login'));
  const second = start(await create());
  await until(() => stateOf(second.id) === 'unwritten', 'the start that failed is seen');
});

test('an archived session is not asked', { timeout }, async t => {
  const { sessions, create, start } = await station(t);
  const id = await create();
  sessions.patch(owner, { id, archived: true });
  assert.throws(() => start(id), { code: 'HTTP-409' });
});
