import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Adapter } from '@polyforge/session/service';
import { topics } from '@polyforge/events';
import { mailboxEventKinds } from '../../src/events.ts';
import { owner, stationServices } from '../../src/services.ts';
import { executionRoutes } from '../../src/engine/routes.ts';
import { socket } from '@polyforge/contract';
import type { RouteRequest } from '@polyforge/contract/host';

test('station test wiring admits local agent mail and records delivery and status events', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-mail-'));
  const prompts: string[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start({ onEvent }) {
      return {
        async prompt(text) {
          prompts.push(text);
          onEvent({ type: 'agent_start' });
          onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          onEvent({ type: 'agent_settled' });
        },
        async deliver(text) { prompts.push(text); },
        async abort() {}, close() {},
      };
    },
  };
  const station = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const session = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  const kinds: string[] = [];
  station.bus.subscribe([topics.mailbox(`session:${session.id}`)], null, event => { if (!('reset' in event)) kinds.push(event.kind); });
  t.after(async () => {
    station.sessions.stop(owner, { id: session.id });
    await rm(state, { recursive: true, force: true });
  });
  const user = station.mailbox.local({ kind: 'user' });
  const sent = await user.send({ to: `agent:${session.id}@localhost`, text: 'local hello' });
  for (let i = 0; i < 50 && (await user.status(sent.id)).state !== 'delivered'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(sent.state, 'delivered');
  assert.equal((await user.status(sent.id)).state, 'delivered');
  assert.equal(prompts.includes('local hello'), true);
  assert.equal((await user.status(sent.id)).read, false);
  assert.equal(kinds.every(kind => (mailboxEventKinds as readonly string[]).includes(kind)), true);
  assert.equal(kinds.includes('msg.status'), true);
  station.sessions.stop(owner, { id: session.id });
  await new Promise(resolve => setTimeout(resolve, 10));
  const later = await user.send({ to: `agent:${session.id}@localhost`, text: 'later' });
  assert.equal(later.state, 'delivered');
  assert.equal(prompts.includes('later'), true);
  assert.equal(station.sessions.store.sessions.has(session.id), true);
});


test('the old message route attributes interactive agents and local humans without marking ordinary mail as owner', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-source-'));
  const adapter: Adapter = { available: async () => true, async start() {
    return { async prompt() {}, async deliver() {}, async abort() {}, close() {} };
  } };
  const station = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const a = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  const b = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  t.after(async () => {
    station.sessions.stop(owner, { id: a.id });
    station.sessions.stop(owner, { id: b.id });
    await rm(state, { recursive: true, force: true });
  });
  const route = executionRoutes.find(row => row.method === 'POST' && row.path === socket.msgSend.path)!;
  const connection = { hub: 'demo', projects: { rows: new Map() }, projectOf: () => undefined };
  const handle = route.handler({ services: station, connection: () => connection } as never);
  const post = (headers: Record<string, string>, body: Record<string, unknown>, identity: Extract<RouteRequest['identity'], { kind: 'user' }> = { kind: 'user', profile: '' }) =>
    handle({ params: {}, rawQuery: '', identity, headers, body: Buffer.from(JSON.stringify(body)), hub: { profile: 'demo' },
      signal: new AbortController().signal } as unknown as RouteRequest);
  const inbox = (id: string) => station.mailbox.local({ kind: 'agent', address: `agent:${id}@localhost` }).inbox();
  await post({ 'x-pf-station-session': a.id }, { to: `session:${b.id}`, text: 'agent hello' });
  const agentMail = (await inbox(a.id)).find(m => m.text === 'agent hello');
  const inB = (await inbox(b.id)).find(m => m.text === 'agent hello');
  assert.equal(inB?.from, `session:${a.id}`);
  assert.equal(inB?.source, 'agent');
  assert.equal(agentMail, undefined);
  await assert.rejects(post({ 'x-pf-station-session': '0faf1898-ea66-41bb-8a09-6fa48381bdee' }, { to: `session:${b.id}`, text: 'bad' }),
    { code: 'AUTH-403' });
  await post({}, { to: `session:${b.id}`, text: 'human hello' });
  const human = (await inbox(b.id)).find(m => m.text === 'human hello');
  assert.equal(human?.from, 'user:owner@localhost');
  assert.equal(human?.source, 'user');
  await assert.rejects(post({}, { to: 'owner', text: 'forged' }), { code: 'CORE-400' });
});


test('ordinary mail to a busy interactive session stays pending and retries through onAvailable', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-busy-'));
  const gate = Promise.withResolvers<void>();
  let settle!: () => void;
  const prompts: string[] = [];
  const adapter: Adapter = { available: async () => true, async start({ onEvent }) {
    settle = () => onEvent({ type: 'prompt_done' });
    return {
      async prompt(text) { prompts.push(text); onEvent({ type: 'agent_start' }); onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } }); await gate.promise; settle(); },
      async deliver() {}, async abort() {}, close() {},
    };
  } };
  const station = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  t.after(async () => { station.sessions.stop(owner, { id }); await rm(state, { recursive: true, force: true }); });
  const running = station.sessions.turn(owner, { id, text: 'hold' });
  await new Promise(resolve => setImmediate(resolve));
  const user = station.mailbox.local({ kind: 'user' });
  const sent = await user.send({ to: `agent:${id}@localhost`, text: 'later' });
  assert.equal(sent.state, 'pending');
  assert.deepEqual(prompts, ['hold']);
  gate.resolve();
  await running;
  for (let i = 0; i < 50 && (await user.status(sent.id)).state !== 'delivered'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await user.status(sent.id)).state, 'delivered');
  assert.deepEqual(prompts, ['hold', 'later']);
  settle();
});
