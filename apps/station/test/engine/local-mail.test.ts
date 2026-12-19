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
import { canonicalAgentAddress, socket } from '@polyforge/contract';
import { AgentInviteNotice } from '@polyforge/messaging/station';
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
  assert.equal(prompts.some(prompt => prompt.includes('local hello') && prompt.includes(sent.id) && prompt.includes('source=user')), true);
  assert.equal((await user.status(sent.id)).read, false);
  assert.equal(kinds.every(kind => (mailboxEventKinds as readonly string[]).includes(kind)), true);
  assert.equal(kinds.includes('msg.status'), true);
  station.sessions.stop(owner, { id: session.id });
  await new Promise(resolve => setTimeout(resolve, 10));
  const later = await user.send({ to: `agent:${session.id}@localhost`, text: 'later' });
  assert.equal(later.state, 'delivered');
  assert.equal(prompts.some(prompt => prompt.includes('later') && prompt.includes(later.id)), true);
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
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0], 'hold');
  assert.equal(prompts[1].includes('later') && prompts[1].includes('source=user'), true);
  settle();
});


test('station direct replies deliver to the exact agent mailbox and notify a missing target locally', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-direct-replies-'));
  const adapter: Adapter = { available: async () => true, async start() {
    return { async prompt() {}, async deliver() {}, async abort() {}, close() {} };
  } };
  const station = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const session = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  t.after(async () => {
    await station.directReplies.detach('demo');
    station.sessions.stop(owner, { id: session.id });
    await rm(state, { recursive: true, force: true });
  });
  const agent = canonicalAgentAddress(session.id);
  await station.directReplies.remember({ profile: 'demo', owner: 'me', conversationId: 'conv_1', messageId: 'msg_orig', recipient: 'peer', agent, seq: 1 });
  const missing = 'agent:0faf1898-ea66-41bb-8a09-6fa48381bdee@localhost';
  await station.directReplies.remember({ profile: 'demo', owner: 'me', conversationId: 'conv_2', messageId: 'msg_orig2', recipient: 'peer', agent: missing, seq: 1 });
  const stamp = new Date().toISOString();
  const pages: Record<string, object[]> = {
    conv_1: [{ id: 'msg_reply', seq: 2, sender_id: 'peer', text: 'human reply', created_at: stamp, reply_to: 'msg_orig' }],
    conv_2: [{ id: 'msg_reply2', seq: 2, sender_id: 'peer', text: 'lost agent', created_at: stamp, reply_to: 'msg_orig2' }],
  };
  station.directReplies.attach('demo', { listMessages: async (conv, after) => Buffer.from(JSON.stringify({ messages: after === 1 ? pages[conv] ?? [] : [] })) });
  await station.directReplies.poll('demo');
  const delivered = (await station.mailbox.local({ kind: 'agent', address: agent }).inbox()).find(row => row.id === 'reply:demo:me:msg_reply');
  assert.equal(delivered?.from, 'user:peer@aihub');
  assert.equal(delivered?.source, 'user');
  assert.equal(delivered?.replyTo, 'msg_orig');
  const notices = await station.mailbox.local({ kind: 'user' }).inbox();
  assert.equal(notices.some(row => row.id === 'direct-reply-failure:demo:me:msg_reply2' && row.text.includes('自动回投失败')), true);
});

test('the message route sends an interactive Agent summary through the Station team operation', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-team-invite-'));
  const adapter: Adapter = { available: async () => true, async start() {
    return { async prompt() {}, async deliver() {}, async abort() {}, close() {} };
  } };
  const station = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const session = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  t.after(async () => {
    station.sessions.stop(owner, { id: session.id });
    await rm(state, { recursive: true, force: true });
  });
  let captured: Parameters<NonNullable<typeof station.teamSend>>[0] | undefined;
  station.teamSend = async input => {
    captured = input;
    return { message: { id: 'msg_team' }, conversationId: 'conv_team', warning: '已发送，自动回投未登记' };
  };
  const route = executionRoutes.find(row => row.method === 'POST' && row.path === socket.msgSend.path)!;
  const connection = { hub: 'demo', root: state, projects: { rows: new Map([['fixture', {}]]) }, projectOf: () => undefined };
  const handle = route.handler({ services: station, connection: () => connection } as never);
  const res = await handle({ params: {}, rawQuery: '', identity: { kind: 'user', profile: 'demo' },
    headers: { 'x-pf-station-session': session.id }, body: Buffer.from(JSON.stringify({ to: 'peer', text: 'summary', project: 'fixture' })),
    hub: { profile: 'demo' }, signal: new AbortController().signal } as never);
  const body = JSON.parse(Buffer.from(res.body).toString());
  assert.equal(body.id, 'msg_team');
  assert.equal(body.warning, '已发送，自动回投未登记');
  assert.equal(captured?.profile, 'demo');
  assert.equal(captured?.agent, canonicalAgentAddress(session.id));
  assert.equal(captured?.body.to, 'peer');
  assert.equal(captured?.body.text, `summary\n\n${AgentInviteNotice}`);
});


test('station local mail keeps a missing logical butler pending, targets an explicit local Machine and refuses an archived restart', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-recover-'));
  const prompts: string[] = [];
  const adapter: Adapter = { available: async () => true, async start({ onEvent }) {
    return {
      async prompt(text) {
        prompts.push(text);
        onEvent({ type: 'agent_start' });
        onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        onEvent({ type: 'agent_settled' });
      },
      async deliver() {}, async abort() {}, close() {},
    };
  } };
  const opts = { state, workspace: state, adapters: { pi: adapter, claude: adapter } };
  const station = stationServices(opts);
  const session = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  t.after(async () => { station.sessions.stop(owner, { id: session.id }); await rm(state, { recursive: true, force: true }); });
  const user = station.mailbox.local({ kind: 'user' });
  assert.equal((await user.send({ to: 'butler:local/missing', text: 'later' })).state, 'pending');
  station.hubs.set('local', { machine: 'm-local', guard: { list: () => [] } } as never);
  const sent = await user.send({ to: `session:${session.id}@m-local`, text: 'local machine' });
  assert.equal((await user.status(sent.id)).state, 'delivered');
  assert.equal(prompts.some(prompt => prompt.includes(sent.id) && prompt.includes('local machine')), true);
  const pending = await user.send({ to: `agent:${session.id}@m-remote`, text: 'remote' }).catch(error => error);
  assert.equal(pending.code, 'CORE-409');
  station.sessions.stop(owner, { id: session.id });
  await new Promise(resolve => setTimeout(resolve, 20));
  await station.sessions.patch(owner, { id: session.id, archived: true });
  const archived = await user.send({ to: `agent:${session.id}@localhost`, text: 'archive me' });
  assert.equal(archived.state, 'failed');
  const before = prompts.length;
  const reboot = stationServices(opts);
  await reboot.reconcile();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(prompts.length, before);
  assert.equal(prompts.some(prompt => prompt.includes('archive me')), false);
  assert.equal((await user.status(sent.id)).state, 'delivered');
});
