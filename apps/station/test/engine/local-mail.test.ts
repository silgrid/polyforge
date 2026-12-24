import { memberMailboxPort } from '@polyforge/execution';
import assert from 'node:assert/strict';
import { appendFile, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Adapter } from '@polyforge/session/service';
import { topics } from '@polyforge/events';
import { mailboxEventKinds } from '../../src/events.ts';
import { Guard, Slots, consumeOwnerAnswer, ownerAnswers, ownerReply, recordOwnerAnswer, revalidation, runTools } from '@polyforge/execution';
import { owner, stationServices } from '../../src/services.ts';
import { localAction, localUserContext } from '../../src/local.ts';
import { executionRoutes } from '../../src/engine/routes.ts';
import { canonicalAgentAddress, socket } from '@polyforge/contract';
import { AgentInviteNotice } from '@polyforge/messaging/station';
import type { RouteRequest } from '@polyforge/contract/host';

const projects = <T = unknown>(rows = new Map<string, T>()) => ({
  rows, rowFor: (_project: string, wi: string) => rows.get(wi),
});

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
  const station = stationServicesW({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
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
  const station = stationServicesW({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const a = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  const b = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  t.after(async () => {
    station.sessions.stop(owner, { id: a.id });
    station.sessions.stop(owner, { id: b.id });
    await rm(state, { recursive: true, force: true });
  });
  const route = executionRoutes.find(row => row.method === 'POST' && row.path === socket.msgSend.path)!;
  const connection = { hub: 'demo', projects: projects(), projectOf: () => undefined };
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
  const station = stationServicesW({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  t.after(async () => { station.sessions.stop(owner, { id }); await rm(state, { recursive: true, force: true }); });
  const running = station.sessions.turn(owner, { id, text: 'hold' });
  await new Promise(resolve => setImmediate(resolve));
  const user = station.mailbox.local({ kind: 'user' });
  const sent = await user.send({ to: `agent:${id}@localhost`, text: 'later' });
  assert.equal(sent.state, 'pending');
  assert.deepEqual(prompts, ['hold']);
  assert.deepEqual(station.directory.list(owner).map(member => member.state), ['running']);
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
  const station = stationServicesW({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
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
  const notices = (await station.mailbox.local({ kind: 'user' }).inbox()).filter(row => row.notice === true);
  assert.equal(notices.filter(row => row.id === 'failure:reply:demo:me:msg_reply2' && row.text.includes('自动回投失败')).length, 1);
  assert.equal(notices.filter(row => row.notice === true).length, 1);
});

test('the message route sends an interactive Agent summary through the Station team operation', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-team-invite-'));
  const adapter: Adapter = { available: async () => true, async start() {
    return { async prompt() {}, async deliver() {}, async abort() {}, close() {} };
  } };
  const station = stationServicesW({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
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
  const connection = { hub: 'demo', root: state, projects: projects(new Map([['fixture', {}]])), projectOf: () => undefined };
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


test('cancelling a slow start fails ordinary mail once without prompting and recovery does not redeliver', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-cancel-start-'));
  const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let target: string | undefined, prompts = 0;
  const adapter: Adapter = { available: async () => true, async start({ id, onEvent }) {
    if (id === target) { ready.resolve(); await release.promise; }
    return {
      async prompt(text) {
        prompts++;
        onEvent({ type: 'agent_start' });
        onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        onEvent({ type: 'agent_settled' });
      },
      async abort() {}, close() {},
    };
  } };
  const opts = { state, workspace: state, adapters: { pi: adapter, claude: adapter } };
  const station = stationServices(opts);
  const sender = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  const targetSession = station.sessions.store.create('pi', state);
  target = targetSession.id;
  const host = station.sessions.hostFor(targetSession);
  t.after(async () => {
    await Promise.all([sender, targetSession].map(session => station.sessions.stop(owner, { id: session.id })));
    await rm(state, { recursive: true, force: true });
  });
  const box = station.mailbox.local({ kind: 'agent', address: `session:${sender.id}` });
  const sending = box.send({ to: `agent:${targetSession.id}@localhost`, text: 'cancel while starting' });
  await ready.promise;
  await host.abort();
  release.resolve();
  const sent = await sending;
  assert.equal(prompts, 0);
  assert.equal(sent.state, 'failed');
  const status = await box.status(sent.id);
  assert.deepEqual([status.state, /cancelled/.test(status.reason ?? '')], ['failed', true]);
  const notices = () => box.inbox().then(rows => rows.filter(row => row.notice === true && row.id === `failure:${sent.id}`));
  assert.equal((await notices()).length, 1);
  await station.mailbox.recover();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(prompts, 0);
  assert.equal((await box.status(sent.id)).state, 'failed');
  assert.equal((await notices()).length, 1);
  const reboot = stationServices(opts);
  await reboot.mailbox.recover();
  const rebooted = reboot.mailbox.local({ kind: 'agent', address: `session:${sender.id}` });
  assert.equal((await rebooted.inbox()).filter(row => row.notice === true && row.id === `failure:${sent.id}`).length, 1);
  assert.equal((await rebooted.status(sent.id)).state, 'failed');
  assert.equal(prompts, 0);
});

test('station local mail keeps a letter for a running ticket until its butler is up, targets an explicit local Machine and refuses an archived restart', async t => {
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
  station.hubs.set('local', { machine: 'm-local', projects: projects(), guard: { list: () => [{ wi: 'wi_a', status: 'active', lane: { project: 'missing' } }] } } as never);
  const waiting = await user.send({ to: 'butler:local/missing', text: 'later', ref: { wi: 'wi_a' } });
  assert.deepEqual([waiting.to, waiting.state], ['butler:local/missing', 'pending']);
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


test('a letter from a step or a ticket butler to the owner names its ticket as its run does; one about a ticket not known here does not', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-slug-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const adapter: Adapter = { available: async () => true, async start() { throw new Error('unexpected session'); } };
  const station = stationServicesW({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const scope = { hub: 'local', project: 'demo' };
  const guard = new Guard({ root: state, hub: scope.hub, bus: station.bus, slots: station.slots, stepTimeoutMs: 60_000,
    async stop() {}, pendingwrites: { async enqueue() {} } });
  t.after(() => guard.close());
  await guard.open('wi_a', { project: scope.project, slug: 'demo#7', header: { lane: 'tiny', steps: [{ id: 'work', run: 'session' }] } }, {});
  station.hubs.set('local', { machine: 'm-local', projects: projects(), guard } as never);
  const { agents: { work: step }, butler } = guard.members('wi_a');
  await station.mailbox.for({ kind: 'butler', wi: 'wi_a' }, scope)
    .send('butler:local/demo', 'butler:local/demo', { text: 'logical butler', ref: { wi: 'wi_a' } });
  for (const [kind, id, wi] of [['step', step, 'wi_a'], ['butler', butler, 'wi_a'], ['step', step, 'wi_gone']] as const) {
    await station.mailbox.local({ kind, address: `session:${id}` })
      .send({ to: 'user:owner@localhost', text: `${kind} ${wi}`, scope, workItem: wi });
  }
  assert.deepEqual((await station.mailbox.local({ kind: 'user' }).inbox()).map(m => [m.text, m.slug]), [
    ['logical butler', 'demo#7'], ['step wi_a', 'demo#7'], ['butler wi_a', 'demo#7'], ['step wi_gone', undefined],
  ]);
});

test('station records a parked formal answer for execution without prompting before the wake', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-formal-exec-'));
  const prompts: string[] = [];
  const adapter: Adapter = { available: async () => true, async start({ onEvent }) {
    return { async prompt(text) { prompts.push(text); onEvent({ type: 'agent_start' });
      onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } }); onEvent({ type: 'agent_settled' }); },
    async deliver() {}, async abort() {}, close() {} };
  } };
  const opts = { state, workspace: state, adapters: { pi: adapter, claude: adapter } };
  const station = stationServices(opts);
  const guard = new Guard({ root: state, hub: 'demo', bus: station.bus, slots: new Slots({ job: 2, task: 2, heavy: 1 }),
    stepTimeoutMs: 0, stop: async () => {}, pendingwrites: { enqueue: async () => {} } });
  t.after(async () => { await guard.close(); await rm(state, { recursive: true, force: true }); });
  let notifies = 0;
  station.hubs.set('demo', { root: state, guard, projectOf: () => 'demo', projects: projects(),
    tools: { resume: async () => {} }, activityRows: () => [], ownerAnswerRecorded: () => { notifies++; } } as never);
  await guard.open('wi_1', { project: 'demo', header: { lane: 'fixture', steps: [{ id: 'build', run: 'session' }] } }, {});
  await mkdir(join(state, 'wi_1', 'lane'), { recursive: true });
  await writeFile(join(state, 'wi_1', 'lane', 'LANE.md'), 'FROZEN_STATION_LANE');
  await guard.apply('wi_1', { kind: 'decision', action: 'park', why: 'question' }, guard.get('wi_1'));
  const run = guard.get('wi_1');
  const receipt = await station.mailbox.answer({ hub: 'demo', project: 'demo' }, run, 'FORMAL_578', 'usr_root');
  assert.equal(receipt.disposition, 'resume');
  assert.equal(receipt.delivered, false);
  assert.deepEqual(prompts, []);
  const recorded = ownerAnswers(state, 'wi_1');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.state, 'pending');
  assert.equal(recorded[0]?.text, 'FORMAL_578');
  assert.match(JSON.stringify(recorded[0]?.frozenLane), /fixture/);
  const scope = { hub: 'demo', project: 'demo' };
  assert.equal((await station.mailbox.for({ kind: 'butler' }, scope).inbox('butler:demo/demo', { unread: true })).length, 0);
  const butler = station.mailbox.for({ kind: 'butler' }, scope);
  await butler.send('butler:demo/demo', 'owner', { text: 'question?', ref: { wi: 'wi_1' } });
  const [question] = await station.mailbox.for({ kind: 'user' }, scope).inbox('owner', { unread: true });
  const beforeValid = notifies, beforeInvalid = ownerAnswers(state, 'wi_1').length;
  for (const bad of ['', '   ', 'bad\0text']) {
    await assert.rejects(ownerReply(station, scope, question!.id, bad), { code: 'CORE-400' });
    assert.equal((await station.mailbox.for({ kind: 'user' }, scope).inbox('owner', { unread: true })).some(row => row.id === question!.id), true);
    assert.equal(ownerAnswers(state, 'wi_1').length, beforeInvalid);
    assert.equal(notifies, beforeValid);
  }
  await ownerReply(station, scope, question!.id, 'ACK_FORMAL');
  const replyId = `reply:${question!.id}`;
  assert.equal(ownerAnswers(state, 'wi_1').find(row => row.id === replyId)?.text, 'ACK_FORMAL');
  assert.match(JSON.stringify(ownerAnswers(state, 'wi_1').find(row => row.id === replyId)?.frozenLane), /fixture/);
  assert.equal(notifies, beforeValid + 1);
  await butler.send('butler:demo/demo', 'owner', { text: 'new question?', ref: { wi: 'wi_1' } });
  const second = (await station.mailbox.for({ kind: 'user' }, scope).inbox('owner', { unread: true }))
    .find(row => row.text === 'new question?');
  const beforeNotify = notifies, beforeCount = ownerAnswers(state, 'wi_1').length;
  await ownerReply(station, scope, question!.id, 'ACK_FORMAL');
  assert.equal(notifies, beforeNotify);
  assert.equal(ownerAnswers(state, 'wi_1').length, beforeCount);
  assert.equal((await station.mailbox.for({ kind: 'user' }, scope).inbox('owner', { unread: true })).some(row => row.id === second?.id), true);
  const beforePlain = ownerAnswers(state, 'wi_1').length, beforePlainNotify = notifies;
  await ownerReply(station, scope, second!.id);
  assert.equal((await station.mailbox.for({ kind: 'user' }, scope).inbox('owner', { unread: true })).some(row => row.id === second?.id), false);
  assert.equal(ownerAnswers(state, 'wi_1').length, beforePlain);
  assert.equal(notifies, beforePlainNotify);
  const normal = await station.mailbox.local({ kind: 'user' }).send({
    to: 'user:owner@localhost', text: 'normal ticket note', ref: { wi: 'wi_1' }, scope });
  await assert.rejects(ownerReply(station, scope, normal.id, 'not formal'), { code: 'CORE-404' });
  assert.equal(notifies, beforeNotify);
  assert.equal(ownerAnswers(state, 'wi_1').length, beforeCount);
  const reboot = stationServices(opts);
  assert.deepEqual(ownerAnswers(state, 'wi_1').filter(row => row.id === recorded[0]!.id).map(row => [row.text, row.state]),
    [['FORMAL_578', 'pending']]);
  await reboot.reconcile();
  assert.deepEqual(prompts, []);
});

test('local show and send normalize the selected Cell machine only and keep other machine IDs remote', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-machine-scope-'));
  const adapter: Adapter = { available: async () => true, async start({ onEvent }) {
    return { async prompt(text) { onEvent({ type: 'agent_start' });
      onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } }); onEvent({ type: 'agent_settled' }); },
    async deliver() {}, async abort() {}, close() {} };
  } };
  const station = stationServicesW({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const session = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  t.after(async () => { station.sessions.stop(owner, { id: session.id }); await rm(state, { recursive: true, force: true }); });
  const svc = { directory: station.directory, mailbox: station.mailbox,
    machines: (cell?: string) => cell === 'default' ? ['m-default'] : cell === 'other' ? ['m-other'] : [] };
  const address = `agent:${session.id}@m-default`;
  const shown = await localAction(svc, localUserContext('default'), 'show', { query: new URLSearchParams({ to: address }) });
  assert.equal((shown as { kind: string; member?: { address: string } }).kind, 'unique');
  assert.equal((shown as { member?: { address: string } }).member?.address, `agent:${session.id}@localhost`);
  const sent = await localAction(svc, localUserContext('default'), 'send', { body: { to: address, text: 'machine one' } });
  assert.equal((sent as { to: string }).to, `session:${session.id}`);
  const foreign = await localAction(svc, localUserContext('default'), 'show', { query: new URLSearchParams({ to: `agent:${session.id}@m-other` }) });
  assert.equal((foreign as { kind: string; reason?: string }).reason, 'remote-unsupported');
  await assert.rejects(localAction(svc, localUserContext('default'), 'send', { body: { to: `agent:${session.id}@m-other`, text: 'no' } }), { code: 'CORE-409' });
  const other = await localAction(svc, localUserContext('other'), 'show', { query: new URLSearchParams({ to: `agent:${session.id}@m-other` }) });
  assert.equal((other as { kind: string }).kind, 'unique');
});


test('pending mail for a butler session waits for the connection and project row on startup', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-wait-butler-'));
  const prompts: string[] = [];
  const adapter: Adapter = { available: async () => true, async start({ onEvent }) {
    return { async prompt(text) { prompts.push(text); onEvent({ type: 'agent_start' });
      onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } }); onEvent({ type: 'agent_settled' }); },
    async deliver() {}, async abort() {}, close() {} };
  } };
  const station = stationServicesW({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const session = await station.sessions.start(owner, { cwd: state, harness: 'pi',
    profile: { kind: 'interactive', env: { PF_BUTLER_TOKEN: 'fixture' } }, butler: { cell: 'demo', project: 'sample', wi: 'wi_a', generation: 1 } });
  t.after(async () => { station.sessions.stop(owner, { id: session.id }); await rm(state, { recursive: true, force: true }); });
  const connection = { root: state, machine: 'm-local', guard: { list: () => [] }, projectOf: () => 'sample', projects: projects() } as Record<string, unknown>;
  station.hubs.set('demo', connection as never);
  const user = station.mailbox.local({ kind: 'user' });
  const sent = await user.send({ to: `agent:${session.id}@localhost`, text: 'wait for butler' });
  assert.equal(sent.state, 'pending');
  assert.equal(prompts.length, 0);
  connection.projects = projects(new Map([['wi_a', { view: () => ({ sessionId: session.id }) }]]));
  await station.mailbox.recover();
  for (let i = 0; i < 50 && (await user.status(sent.id)).state !== 'delivered'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await user.status(sent.id)).state, 'delivered');
  assert.equal(prompts.some(prompt => prompt.includes('wait for butler')), true);
});


test('a direct reply to an archived session leaves one local human notice visible across restart', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-direct-archived-'));
  const adapter: Adapter = { available: async () => true, async start() {
    return { async prompt() {}, async deliver() {}, async abort() {}, close() {} };
  } };
  const opts = { state, workspace: state, adapters: { pi: adapter, claude: adapter } };
  const station = stationServices(opts);
  const session = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  station.sessions.stop(owner, { id: session.id });
  await new Promise(resolve => setTimeout(resolve, 20));
  await station.sessions.patch(owner, { id: session.id, archived: true });
  t.after(() => rm(state, { recursive: true, force: true }));
  const agent = canonicalAgentAddress(session.id);
  await station.directReplies.remember({ profile: 'demo', owner: 'me', conversationId: 'conv_a', messageId: 'orig_a',
    recipient: 'peer', agent, seq: 1 });
  const stamp = new Date().toISOString();
  station.directReplies.attach('demo', { listMessages: async (_conv, after) => Buffer.from(JSON.stringify({
    messages: after === 1 ? [{ id: 'reply_a', seq: 2, sender_id: 'peer', text: 'late reply', created_at: stamp, reply_to: 'orig_a' }] : [],
  })) });
  await station.directReplies.poll('demo');
  await station.directReplies.detach('demo');
  const notices = () => station.mailbox.local({ kind: 'user' }).inbox().then(rows =>
    rows.filter(row => row.notice === true && row.id === 'failure:reply:demo:me:reply_a'));
  assert.equal((await notices()).length, 1);
  assert.match((await notices())[0]!.text, /自动回投失败/);
  assert.equal((await notices())[0]!.from, `session:${session.id}`);
  const reboot = stationServices(opts);
  await reboot.reconcile();
  const rebooted = await reboot.mailbox.local({ kind: 'user' }).inbox();
  assert.equal(rebooted.filter(row => row.notice === true && row.id === 'failure:reply:demo:me:reply_a').length, 1);
});


test('a formal answer left unconfirmed when a Step dispatch expires persists for execution without a notice', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-formal-expire-'));
  const adapter: Adapter = { available: async () => true, async start() {
    return { async prompt() {}, async deliver() {}, async abort() {}, close() {} };
  } };
  const opts = { state, workspace: state, adapters: { pi: adapter, claude: adapter } };
  const station = stationServices(opts);
  const session = await station.sessions.start(owner, { cwd: state, harness: 'pi', profile: { kind: 'step', env: {} } });
  const dispatch = { step: 'build', round: 1, session: session.id };
  const run = { wi: 'wi_exp', lane: { project: 'demo', header: { lane: 'fixture' }, marker: 'FROZEN_EXPIRE' },
    status: 'active', awaiting: 'session', session: session.id, step: 'build', round: 1, seq: 2 };
  const cellRoot = join(state, 'cells', 'demo', 'capsules');
  t.after(async () => { station.sessions.stop(owner, { id: session.id }); await rm(state, { recursive: true, force: true }); });
  const answer = await station.mailbox.answer({ hub: 'demo', project: 'demo' }, run, 'HANDOFF_FORMAL', 'usr_root');
  const reboot = stationServices(opts);
  reboot.hubs.set('default', { root: join(state, 'cells', 'default', 'capsules'), guard: { list: () => [] },
    projects: projects(), projectOf: () => undefined } as never);
  await reboot.mailbox.recover();
  assert.equal((await reboot.mailbox.message({ hub: 'demo', project: 'demo' }, answer.id))?.status, 'pending');
  assert.equal(ownerAnswers(state, 'wi_exp').length, 0);
  assert.equal(ownerAnswers(cellRoot, 'wi_exp').length, 0);
  reboot.bindExecutionCell('demo', { root: cellRoot, guard: { list: () => [run] } });
  const answerPath = join(cellRoot, 'wi_exp', 'owner-answers.jsonl');
  await mkdir(answerPath, { recursive: true });
  await assert.rejects(reboot.mailbox.expireDispatch(session.id, 'dispatch-ended', dispatch));
  assert.equal((await reboot.mailbox.message({ hub: 'demo', project: 'demo' }, answer.id))?.status, 'pending');
  await rm(answerPath, { recursive: true, force: true });
  await reboot.mailbox.expireDispatch(session.id, 'dispatch-ended', dispatch);
  const recorded = ownerAnswers(cellRoot, 'wi_exp');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.id, answer.id);
  assert.equal(recorded[0]?.state, 'pending');
  assert.equal(recorded[0]?.text, 'HANDOFF_FORMAL');
  assert.match(JSON.stringify(recorded[0]?.frozenLane), /FROZEN_EXPIRE/);
  assert.equal(ownerAnswers(state, 'wi_exp').length, 0);
  assert.equal((await reboot.mailbox.message({ hub: 'demo', project: 'demo' }, answer.id))?.status, 'failed');
  assert.equal((await reboot.mailbox.local({ kind: 'user' }).inbox()).some(row => row.notice === true), false);
});


const restartLane = { project: 'demo', header: { lane: 'fixture', steps: [{ id: 'fix', run: 'session' }, { id: 'review', run: 'session' }] } };
function restartMail(session: string, id: string, text: string, from: 'owner' | 'user:owner@localhost' = 'owner') {
  const dispatch = { step: 'fix', round: 1, session };
  return { id, from, to: `session:${session}` as const, text, at: '2026-01-01T00:00:00.000Z', read: false, status: 'pending' as const,
    hub: 'demo', project: 'demo', scope: { hub: 'demo', project: 'demo' }, workItem: 'wi', step: 'fix', source: 'user' as const, dispatch, toDispatch: dispatch };
}
async function stepWorld(t: TestContext, name: string) {
  const prompts: string[] = [];
  const adapter: Adapter = { available: async () => true, async start({ onEvent }) {
    return {
      async prompt(text) {
        prompts.push(text);
        onEvent({ type: 'agent_start' });
        onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        onEvent({ type: 'agent_settled' });
      },
      async deliver(text) { prompts.push(text); }, async abort() {}, close() {},
    };
  } };
  const state = await mkdtemp(join(tmpdir(), `station-${name}-`));
  const station = stationServicesW({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const session = station.sessions.store.stage('pi', state, undefined, undefined, 'step').publish();
  const root = join(state, 'cell');
  function fresh() {
    const guard: Guard = new Guard({ root, hub: 'demo', bus: station.bus, slots: station.slots,
      stepTimeoutMs: 60_000, stop: async (_, id, cause) => tools.close(id, cause), pendingwrites: { enqueue: async () => {} } });
    const tools = runTools({ root, hub: 'demo', guard, sessions: station.sessions, mailbox: station.mailbox });
    return guard;
  }
  const guard = fresh();
  t.after(async () => { station.sessions.stop(owner, { id: session.id }); await guard.close(); await rm(state, { recursive: true, force: true }); });
  return { prompts, state, station, session, root, guard, fresh };
}

test('station restart replays one directly resumed formal answer before brief, keeps ordinary mail failed and is idempotent', async t => {
  const { prompts, state, station, session, root, guard } = await stepWorld(t, 'restart-formal');
  station.hubs.set('demo', { root, guard, projects: projects(), projectOf: () => undefined, turnLimits: () => ({}) } as never);
  await guard.open('wi', restartLane, {});
  await guard.apply('wi', { kind: 'step.started', step: 'fix', session: session.id });
  await guard.apply('wi', { kind: 'step.ended', session: session.id, cause: 'station_restart' });
  await station.mailbox.ingest(restartMail(session.id, 'formal-one', 'FORMAL_ONE'));
  await station.mailbox.ingest(restartMail(session.id, 'ordinary-one', 'ORDINARY_ONE', 'user:owner@localhost'));
  station.bindExecutionCell('demo', { root });
  await station.mailbox.expireDispatch(session.id, 'dispatch-ended', undefined, { retainFormal: true });
  await station.mailbox.recover();
  assert.equal((await station.mailbox.message({ hub: 'demo', project: 'demo' }, 'formal-one'))?.status, 'pending');
  assert.equal((await station.mailbox.local({ kind: 'user' }).status('ordinary-one')).state, 'failed');
  await guard.apply('wi', { kind: 'step.started', step: 'fix', session: session.id });
  await station.sessions.resume(owner, { id: session.id, profile: { kind: 'step', env: {} } });
  await station.mailbox.resume(session.id, 'formal');
  assert.deepEqual(prompts, ['FORMAL_ONE']);
  assert.equal((await station.mailbox.message({ hub: 'demo', project: 'demo' }, 'formal-one'))?.status, 'delivered');
  const before = await station.mailbox.message({ hub: 'demo', project: 'demo' }, 'formal-one');
  await guard.apply('wi', { kind: 'step.ended', session: session.id, cause: 'station_restart' });
  await guard.apply('wi', { kind: 'step.started', step: 'fix', session: session.id });
  await station.mailbox.expireDispatch(session.id, 'dispatch-ended', undefined, { retainFormal: true });
  await station.mailbox.resume(session.id, 'formal');
  await station.mailbox.recover();
  assert.deepEqual(prompts, ['FORMAL_ONE']);
  const after = await station.mailbox.message({ hub: 'demo', project: 'demo' }, 'formal-one');
  assert.deepEqual([after?.id, after?.text, after?.dispatch, after?.toDispatch, after?.at], [before?.id, before?.text, before?.dispatch, before?.toDispatch, before?.at]);
  assert.equal(ownerAnswers(root, 'wi').length, 0);
  assert.equal((await station.mailbox.local({ kind: 'user' }).status('ordinary-one')).reason, 'dispatch-ended');
  await appendFile(join(state, 'sessions', session.id, 'history.jsonl'),
    JSON.stringify({ id: 'echo-entry', message: { role: 'user', content: [{ type: 'text', text: 'FORMAL_ECHO' }] }, requestId: 'formal-echo' }) + '\n');
  await station.mailbox.ingest(restartMail(session.id, 'formal-echo', 'FORMAL_ECHO'));
  assert.equal((await station.mailbox.message({ hub: 'demo', project: 'demo' }, 'formal-echo'))?.status, 'delivered');
  assert.deepEqual(prompts, ['FORMAL_ONE']);
});

test('formal answers for an ended or changed Step stay with execution without an ordinary failure notice', async t => {
  for (const [i, decision] of [
    { action: 'next' as const, target: 'review', why: 'next' },
    { action: 'done' as const, why: 'done' },
    { action: 'park' as const, why: 'park' },
    undefined,
  ].entries()) {
    const { prompts, station, session, root, guard } = await stepWorld(t, `formal-end-${i}`);
    station.hubs.set('demo', { root, guard, projects: projects(), projectOf: () => undefined, turnLimits: () => ({}) } as never);
    await guard.open('wi', restartLane, {});
    await guard.apply('wi', { kind: 'step.started', step: 'fix', session: session.id });
    await guard.apply('wi', { kind: 'step.ended', session: session.id, cause: 'station_restart' });
    const id = `formal-end-${i}`;
    await station.mailbox.ingest(restartMail(session.id, id, 'FORMAL_END'));
    station.bindExecutionCell('demo', { root });
    await station.mailbox.recover();
    assert.equal((await station.mailbox.message({ hub: 'demo', project: 'demo' }, id))?.status, 'pending');
    if (decision) await guard.apply('wi', { ...decision, kind: 'decision' }, guard.get('wi'));
    else await guard.apply('wi', { kind: 'step.started', step: 'fix', session: 'new-instance' });
    assert.deepEqual(ownerAnswers(root, 'wi').map(a => [a.id, a.text, a.state]), [[id, 'FORMAL_END', 'pending']]);
    assert.equal((await station.mailbox.message({ hub: 'demo', project: 'demo' }, id))?.status, 'failed');
    assert.equal((await station.mailbox.local({ kind: 'user' }).inbox()).some(row => row.notice === true), false);
    assert.deepEqual(prompts, []);
  }
});

test('a recorded answer completes the interrupted close without a second Step delivery', async t => {
  const { prompts, station, session, root, guard } = await stepWorld(t, 'recorded');
  station.hubs.set('demo', { root, guard, projectOf: () => undefined, turnLimits: () => ({}) } as never);
  await guard.open('wi', restartLane, {});
  await guard.apply('wi', { kind: 'step.started', step: 'fix', session: session.id });
  for (const id of ['pending', 'consumed']) {
    const mail = restartMail(session.id, id, id);
    await station.mailbox.ingest(mail);
    recordOwnerAnswer(root, 'wi', { ...mail, wi: 'wi' });
  }
  consumeOwnerAnswer(root, 'wi', 'consumed');
  await guard.recover();
  await guard.apply('wi', { kind: 'step.started', step: 'fix', session: session.id });
  await station.sessions.resume(owner, { id: session.id, profile: { kind: 'step', env: {} } });
  await station.mailbox.resume(session.id, 'formal');
  assert.deepEqual(prompts, []);
  assert.deepEqual(ownerAnswers(root, 'wi').map(a => a.state), ['pending', 'consumed']);
  for (const id of ['pending', 'consumed']) assert.equal((await station.mailbox.message({ hub: 'demo', project: 'demo' }, id))?.status, 'failed');
});

test('losing the claim seals old mail before quarantine even before Guard recovery', async t => {
  for (const startup of [true, false]) {
    const { prompts, station, session, root, guard, fresh } = await stepWorld(t, 'lost-claim');
    await guard.open('wi', restartLane, {});
    await guard.apply('wi', { kind: 'step.started', step: 'fix', session: session.id });
    await station.mailbox.ingest(restartMail(session.id, 'old', 'OLD'));
    const current = startup ? fresh() : guard;
    station.bindExecutionCell('demo', { root, guard: current });
    if (!startup) await current.recover();
    const check = revalidation({ root, guard: current, log() {}, async lost() {}, claims: { sessionID: () => 'old', forget() {} },
      verify: async () => ({ matches: false, status: 'ready' }) });
    assert.equal(await check.verify(['wi'], startup), 1);
    const old = (await readdir(root)).find(name => name.startsWith('wi.quarantined.'))!;
    assert.deepEqual(ownerAnswers(root, old).map(a => [a.id, a.frozenLane]), [['old', restartLane]]);
    assert.equal((await station.mailbox.message({ hub: 'demo', project: 'demo' }, 'old'))?.status, 'failed');
    await mkdir(join(root, 'wi'));
    await copyFile(join(root, old, 'ledger.jsonl'), join(root, 'wi', 'ledger.jsonl'));
    await current.open('wi', restartLane, {});
    await current.apply('wi', { kind: 'step.started', step: 'fix', session: session.id });
    station.hubs.set('demo', { root, guard: current, turnLimits: () => ({}) } as never);
    await station.sessions.resume(owner, { id: session.id, profile: { kind: 'step', env: {} } });
    await station.mailbox.resume(session.id, 'formal');
    assert.deepEqual(prompts, []);
    await current.close();
  }
});

function wire(station: any) {
  const set = station.hubs.set.bind(station.hubs);
  station.hubs.set = (profile: string, c: any) => {
    c.projects ??= { rowFor: () => undefined };
    c.memberMailbox ??= memberMailboxPort({ runs: () => c.guard.list(), members: (wi: string) => c.guard.members(wi),
      startedStep: (wi: string, id: string) => c.guard.ledger(wi).findLast((e: any) => e.change.kind === 'step.started' && e.change.session === id)?.change.step,
      butlerSession: (wi: string, project: string) => c.projects.rowFor(project, wi)?.view().sessionId, logicalButler: (project: string) => `butler:${profile}/${project}` as never });
    c.tools = { undelivered: () => false, ...c.tools };
    c.guard.onChange?.((e: any) => station.recheckTicket(profile, e.wi));
    return set(profile, c);
  };
  return station;
}
function stationServicesW(...args: Parameters<typeof stationServices>): ReturnType<typeof stationServices> { return wire(stationServices(...args)); }

test("an owner's answers to one ticket are kept in the order they came, even while the first still waits for its capsule", async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-formal-order-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const adapter: Adapter = { available: async () => true, async start() { throw new Error('no sessions in this fixture'); } };
  const station = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const root = join(state, 'capsules'), scope = { hub: 'demo', project: 'demo' };
  const reads: PromiseWithResolvers<void>[] = [];
  station.bindExecutionCell('demo', { root, placeCapsule: async wi => {
    if (wi === 'other') return;
    const read = Promise.withResolvers<void>();
    reads.push(read);
    if (reads.length > 1) read.resolve();
    await read.promise;
  } });
  const reply = (id: string, wi = 'wi') => station.replyOwnerAnswer({ scope, text: id,
    mail: { id, from: 'butler:demo/demo', to: 'owner', text: '?', at: new Date().toISOString(), read: false, ref: { wi } } });
  const kept = () => ownerAnswers(root, 'wi').map(answer => answer.text);
  const first = reply('first'), second = reply('second');
  await reply('third', 'other');
  assert.deepEqual(kept(), [], 'another ticket does not wait');
  reads[0]!.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(kept(), ['first', 'second']);

  reads.length = 0;
  const lost = assert.rejects(reply('fourth'), /AIHub is away/), next = reply('fifth');
  await new Promise(resolve => setImmediate(resolve));
  reads[0]!.reject(new Error('AIHub is away'));
  await Promise.all([lost, next]);
  assert.deepEqual(kept(), ['first', 'second', 'fifth'], 'a failed one is refused to its sender and holds up nothing');
});
