import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { failure } from '@polyforge/kernel';
import { TaskSlots, type Adapter } from '@polyforge/session/host';
import { topics } from '@polyforge/events';
import { mailboxEventKinds } from '../../src/events.ts';
import { TokenRegistry } from '@polyforge/identity';
import { Guard, Slots, connect, consumeOwnerAnswer, ownerAnswerPath, ownerAnswers, ownerReply, recordOwnerAnswer, revalidation, runTools } from '@polyforge/execution';
import { owner, stationServices } from '../../src/services.ts';
import { engine } from './hub-engine.ts';
import { wiredServices } from './wired.ts';
import { localAction, localUserContext } from '@polyforge/messaging/host';
import { executionRoutes } from '../../src/engine/routes.ts';
import { canonicalAgentAddress, socket } from '@polyforge/contract';
import type { RouteRequest } from '@polyforge/contract/host';

const projects = <T = unknown>(rows = new Map<string, T>()) => ({
  rows, rowFor: (_project: string, wi: string) => rows.get(wi),
});

function formalLog(root: string, wi: string) {
  const file = ownerAnswerPath(root, wi);
  if (!existsSync(file)) return { written: [] as Array<Record<string, unknown>>, consumed: [] as string[] };
  const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
  return {
    written: rows.filter(row => typeof row.id === 'string'),
    consumed: rows.flatMap(row => typeof row.consumed === 'string' ? [row.consumed] : []),
  };
}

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
  const station = wiredServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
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
  const station = wiredServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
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
  const station = wiredServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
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

test('a letter waiting for a session goes to the owner once it is archived', { timeout: 30_000 }, async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-archive-'));
  const prompts: string[] = [];
  let starts = 0;
  const adapter: Adapter = { available: async () => true, async start({ onEvent, onExit }) {
    starts++;
    return {
      async prompt(text) { prompts.push(text); onEvent({ type: 'agent_start' }); onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } }); },
      async deliver() {}, async abort() {}, close() { setImmediate(() => onExit()); },
    };
  } };
  const station = wiredServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  const writer = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  t.after(async () => {
    for (const session of [id, writer.id]) await station.sessions.stop(owner, { id: session });
    await rm(state, { recursive: true, force: true });
  });
  const running = station.sessions.turn(owner, { id, text: 'hold' }).catch(() => undefined);
  await new Promise(resolve => setImmediate(resolve));
  const sent = await station.mailbox.local({ kind: 'agent', address: `session:${writer.id}` }).send({ to: `session:${id}`, text: 'later' });
  assert.deepEqual([sent.state, prompts], ['pending', ['hold']]);
  const free: unknown[] = [];
  station.sessions.onAvailable(id, 'user', () => { free.push(station.sessions.store.sessions.get(id)!.archived); });
  const before = starts;
  await station.sessions.patch(owner, { id, archived: true });
  await running;
  assert.ok(free.length && free.every(archived => archived === true), `told it is free while archived: ${JSON.stringify(free)}`);
  const inbox = () => station.mailbox.local({ kind: 'user' }).inbox();
  for (const end = Date.now() + 20_000; !(await inbox()).some(mail => mail.text === 'later'); await new Promise(resolve => setTimeout(resolve, 10))) {
    assert.ok(Date.now() < end, 'the letter reaches the owner');
  }
  assert.deepEqual([prompts, starts, station.sessions.hosts.get(id)!.status().running], [['hold'], before, false]);
});

test('the message route sends a session\'s letter to a person through the post office, never into the chat', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-person-letter-'));
  const adapter: Adapter = { available: async () => true, async start() {
    return { async prompt() {}, async deliver() {}, async abort() {}, close() {} };
  } };
  const station = wiredServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const session = await station.sessions.start(owner, { cwd: state, harness: 'pi' });
  t.after(async () => {
    station.office.detach('demo');
    station.sessions.stop(owner, { id: session.id });
    await rm(state, { recursive: true, force: true });
  });
  station.sessions.patch(owner, { id: session.id, name: '排查 401' });
  station.sessions.patch(owner, { id: session.id, public: true });
  const sent: Record<string, unknown>[] = [], registered: { id?: string; name?: string; public?: boolean; projects?: string[] | null }[][] = [];
  const connection = { hub: 'demo', root: state, projects: projects(new Map([['fixture', {}]])), projectOf: () => 'fixture', projectsAt: () => ['fixture'],
    guard: { list: () => [] } };
  station.hubs.set('demo', connection as never);
  station.office.attach('demo', { version: () => 2, machine: 'm-one', user: () => 'usr_me', builtin: false, client: {
    async reportAgents({ agents }: { agents: typeof registered[number] }) { registered.push(agents); return { refused: [] }; },
    async sendAgentLetter(letter: Record<string, unknown>) { sent.push(letter); return { ...letter, conversation_id: 'conv_1' }; },
  } as never });
  const route = executionRoutes.find(row => row.method === 'POST' && row.path === socket.msgSend.path)!;
  const handle = route.handler({ services: station, connection: () => connection } as never);
  const res = await handle({ params: {}, rawQuery: '', identity: { kind: 'user', profile: 'demo' },
    headers: { 'x-pf-station-session': session.id }, body: Buffer.from(JSON.stringify({ to: 'peer', text: 'summary', project: 'fixture' })),
    hub: { profile: 'demo' }, signal: new AbortController().signal } as never);
  const body = JSON.parse(Buffer.from(res.body).toString());
  await assert.rejects(handle({ params: {}, rawQuery: '', identity: { kind: 'user', profile: 'demo' }, headers: { 'x-pf-station-session': session.id },
    body: Buffer.from(JSON.stringify({ to: 'peer', text: 'summary', ref: { wi: 'wi_7' } })), hub: { profile: 'demo' }, signal: new AbortController().signal } as never),
  { code: 'CORE-400' });
  assert.deepEqual([body.state, body.to], ['sent', 'user:peer@aihub']);
  assert.deepEqual(sent, [{ id: body.id, from_agent: `agent:${session.id}`, to_user: 'peer', text: 'summary' }]);
  assert.deepEqual(registered[0]!.map(({ id, name, public: listed, projects: bound }) => ({ id, name, listed, bound })),
    [{ id: session.id, name: '排查 401', listed: true, bound: ['fixture'] }]);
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

test('station local mail keeps a letter for a running ticket until its butler is up and refuses an archived restart', async t => {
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
  station.hubs.set('local', { machine: 'm-local', projects: projects(),
    guard: { list: () => [{ wi: 'wi_a', status: 'active', lane: { project: 'missing' } }], placeOf: () => ({ project: 'missing', open: true }) } } as never);
  const waiting = await user.send({ to: 'butler:local/missing', text: 'later', ref: { wi: 'wi_a' } });
  assert.deepEqual([waiting.to, waiting.state], ['butler:local/missing', 'pending']);
  station.hubs.set('local', { machine: 'm-local', guard: { list: () => [] } } as never);
  const sent = await user.send({ to: `session:${session.id}`, text: 'to the session' });
  assert.equal((await user.status(sent.id)).state, 'delivered');
  assert.equal(prompts.some(prompt => prompt.includes(sent.id) && prompt.includes('to the session')), true);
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
  const station = wiredServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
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
  const initialLog = formalLog(state, 'wi_1');
  assert.deepEqual(initialLog.written.map(row => row.id), [receipt.id]);
  assert.deepEqual(initialLog.consumed, []);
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
  const replyLog = formalLog(state, 'wi_1');
  assert.equal(replyLog.written.filter(row => row.id === replyId).length, 1);
  assert.deepEqual(replyLog.consumed, []);
  assert.equal((await station.mailbox.message(scope, replyId))?.status, 'delivered');
  assert.equal((await station.mailbox.message(scope, question!.id))?.read, true);
  await butler.send('butler:demo/demo', 'owner', { text: 'new question?', ref: { wi: 'wi_1' } });
  const second = (await station.mailbox.for({ kind: 'user' }, scope).inbox('owner', { unread: true }))
    .find(row => row.text === 'new question?');
  const beforeNotify = notifies, beforeCount = ownerAnswers(state, 'wi_1').length;
  await ownerReply(station, scope, question!.id, 'ACK_FORMAL');
  assert.equal(notifies, beforeNotify);
  assert.equal(ownerAnswers(state, 'wi_1').length, beforeCount);
  assert.equal(formalLog(state, 'wi_1').written.filter(row => row.id === replyId).length, 1);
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

  await guard.open('wi_2', { project: 'demo', header: { lane: 'fixture', steps: [{ id: 'build', run: 'session' }] } }, {});
  await guard.apply('wi_2', { kind: 'decision', action: 'park', why: 'question' }, guard.get('wi_2'));
  const asked = await butler.send('butler:demo/demo', 'owner', { text: 'which way?', ref: { wi: 'wi_2' } });
  const answeredQ = await station.mailbox.answer(scope, guard.get('wi_2'), 'LEFT', 'usr_root');
  assert.equal(answeredQ.id, `reply:${asked.id}`);
  const qLog = formalLog(state, 'wi_2');
  assert.deepEqual(qLog.written.map(row => row.id), [`reply:${asked.id}`]);
  assert.deepEqual(qLog.consumed, []);
  assert.equal((await station.mailbox.message(scope, asked.id))?.read, true);
  assert.deepEqual(await station.mailbox.questions(scope, 'wi_2'), []);

  await guard.open('wi_3', { project: 'demo', header: { lane: 'fixture', steps: [{ id: 'build', run: 'session' }] } }, {});
  await guard.apply('wi_3', { kind: 'decision', action: 'park', why: 'question' }, guard.get('wi_3'));
  const firstNoQ = await station.mailbox.answer(scope, guard.get('wi_3'), 'SAME_WORDS', 'usr_root');
  const secondNoQ = await station.mailbox.answer(scope, guard.get('wi_3'), 'SAME_WORDS', 'usr_root');
  assert.notEqual(firstNoQ.id, secondNoQ.id);
  const noQLog = formalLog(state, 'wi_3');
  assert.deepEqual(
    noQLog.written.map(row => [row.id, row.text]),
    [[firstNoQ.id, 'SAME_WORDS'], [secondNoQ.id, 'SAME_WORDS']],
  );
  assert.deepEqual(noQLog.consumed, []);
});

test('the host registers its ordinary open sessions alone, and says of a ticket\'s butler where its letters go', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-registers-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const adapter: Adapter = { available: async () => true, async start() { throw new Error('unexpected session'); } };
  const off = join(state, 'off'), unbound = join(state, 'unbound');
  const station = wiredServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter },
    workspaces: { of: () => undefined, projects: async () => [], pairs: () => [], protectedPath: () => false, disabledAt: cwd => cwd === off, deletedAt: () => undefined } });
  const { store } = station.sessions;
  const plain = store.create('pi', state), archived = store.create('pi', state);
  store.update(plain, { firstMessage: `  查一下\n401  ${'长'.repeat(60)}` });
  store.update(archived, { archived: true });
  for (const session of [archived, store.create('pi', off), store.create('pi', unbound)]) store.update(session, { firstMessage: '帮我看看' });
  store.create('pi', state, undefined, { kind: 'butler', butler: { cell: 'demo', project: 'fixture', wi: 'wi_run', generation: 1 } });
  store.stage('pi', state, undefined, undefined, 'step').publish();
  const reports: { id: string; auto_name?: string }[][] = [], receipts: { id: string; outcome: string }[] = [];
  const claims = new Map([['wi_run', 'fixture'], ['wi_new', 'fixture'], ['wi_again', 'fixture']]);
  const run = (wi: string, status: string, awaiting: string | null = 'butler') => ({ wi, status, awaiting, lane: { project: 'fixture' } });
  station.hubs.set('demo', { hub: 'demo', root: state, projectOf: () => undefined, projectsAt: (cwd: string) => cwd === unbound ? [] : ['fixture'], projects: projects(),
    claims: { sessionID: (wi: string) => claims.has(wi) ? 'held' : undefined, projectOf: (wi: string) => claims.get(wi) },
    guard: { list: () => [run('wi_run', 'active'), run('wi_let_go', 'needs_owner'), run('wi_again', 'needs_owner', null)], ledger: () => [], members: (wi: string) => ({ agents: {}, butler: `fixed-${wi}`, woken: {} }) } } as never);
  t.after(() => station.office.detach('demo'));
  station.office.attach('demo', { version: () => 2, machine: 'm-one', user: () => 'usr_me', builtin: false, client: {
    async reportAgents({ agents }: { agents: typeof reports[number] }) { reports.push(agents); return { refused: [] }; },
    async reportMail(rows: typeof receipts) { receipts.push(...rows); },
  } as never });
  await station.office.sync('demo');
  assert.deepEqual(reports.map(rows => rows.map(({ id, auto_name }) => [id, auto_name])), [[[plain.id, `查一下 401 ${'长'.repeat(32)}`]]]);

  const wis = ['wi_run', 'wi_new', 'wi_again', 'wi_let_go'];
  await station.office.receive('demo', { queries: [], messages: wis.map((wi, n) => ({ id: `msg_${wi}`, seq: n + 1, conversation_id: `conv_${n}`,
    to_agent: `butler:${wi}`, from_agent: `agent:${plain.id}`, sender_id: 'usr_2', sender_name: '王五', text: wi, created_at: new Date().toISOString() })) });
  assert.deepEqual(receipts.map(row => row.outcome), wis.map(() => 'stored'));
  const kept = (wi: string) => { const letter = station.mailbox.letter(`msg_${wi}`)!; return [letter.to, letter.status, letter.workItem]; };
  assert.deepEqual(kept('wi_run'), ['session:fixed-wi_run', 'pending', 'wi_run']);
  for (const wi of ['wi_new', 'wi_again']) assert.deepEqual(kept(wi), ['butler:demo/fixture', 'pending', wi]);
  assert.equal(kept('wi_let_go')[0], 'user:owner@localhost');
});

test('an address at AIHub reaches a session of this host here; one that is not here needs a connection', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-here-'));
  const adapter: Adapter = { available: async () => true, async start({ onEvent }) {
    return { async prompt(text) { onEvent({ type: 'agent_start' });
      onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } }); onEvent({ type: 'agent_settled' }); },
    async deliver() {}, async abort() {}, close() {} };
  } };
  const station = wiredServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const start = () => station.sessions.start(owner, { cwd: state, harness: 'pi' });
  const session = await start(), writer = await start(), gone = await start();
  station.sessions.store.update(station.sessions.store.sessions.get(session.id)!, { firstMessage: '帮我看看' });
  t.after(async () => {
    for (const { id } of [session, writer]) station.sessions.stop(owner, { id });
    await rm(state, { recursive: true, force: true });
  });
  const { directory, mailbox, office } = station, svc = { directory, mailbox, office };
  const actor = { kind: 'agent' as const, address: `session:${writer.id}` as const };
  const ctx = { kind: 'session' as const, session: writer.id, address: actor.address, actor, directoryActor: { kind: 'session' as const, id: writer.id } };
  const show = async (to: string) => await localAction(svc, ctx, 'show', { query: new URLSearchParams({ to }) }) as { kind: string; reason?: string; member?: { address: string } };
  const send = async (to: string, text: string, aboutWi?: string) => await localAction(svc, ctx, 'send', { body: { to, text, aboutWi } }) as { to: string; id: string };
  assert.equal((await show(`agent:${session.id}@aihub`)).member?.address, `agent:${session.id}@localhost`);
  assert.equal((await send(`agent:${session.id}@aihub`, 'here')).to, `session:${session.id}`);
  const about = async (to: string) => mailbox.letter((await send(to, 'about', 'wi_7')).id)?.ref;
  assert.deepEqual([await about(`agent:${session.id}@localhost`), await about(`agent:${session.id}@aihub`)], [{ wi: 'wi_7' }, { wi: 'wi_7' }]);
  const elsewhere = 'agent:0faf1898-ea66-41bb-8a09-6fa48381bdee@aihub';
  await assert.rejects(send(elsewhere, 'no', 'wi_7'), { code: 'CORE-400', message: /--about-wi/ });
  assert.equal((await show(elsewhere)).reason, 'not-on-this-host');
  await assert.rejects(send(elsewhere, 'no'), { code: 'CORE-409' });
  await assert.rejects(send('agent:0faf1898-ea66-41bb-8a09-6fa48381bdee@localhost', 'no'), { code: 'CORE-404' });
  station.sessions.patch(owner, { id: gone.id, name: '旧会话' });
  station.sessions.stop(owner, { id: gone.id });
  await new Promise(resolve => setTimeout(resolve, 20));
  station.sessions.patch(owner, { id: gone.id, archived: true });
  assert.equal((await send(`agent:${gone.id}@localhost`, 'late')).to, 'user:owner@localhost');
  const kept = (await mailbox.local({ kind: 'user' }).inbox()).at(-1)!;
  assert.deepEqual([kept.text, kept.was], ['late', { address: `session:${gone.id}`, name: '旧会话' }]);
});

test('pending mail for a butler session waits for the connection and project row on startup', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-wait-butler-'));
  const prompts: string[] = [];
  const adapter: Adapter = { available: async () => true, async start({ onEvent }) {
    return { async prompt(text) { prompts.push(text); onEvent({ type: 'agent_start' });
      onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } }); onEvent({ type: 'agent_settled' }); },
    async deliver() {}, async abort() {}, close() {} };
  } };
  const station = wiredServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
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
  const station = wiredServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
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
    assert.deepEqual(formalLog(root, 'wi'), { written: [], consumed: [] });
    if (decision) await guard.apply('wi', { ...decision, kind: 'decision' }, guard.get('wi'));
    else await guard.apply('wi', { kind: 'step.started', step: 'fix', session: 'new-instance' });
    assert.deepEqual(ownerAnswers(root, 'wi').map(a => [a.id, a.text, a.state]), [[id, 'FORMAL_END', 'pending']]);
    const endLog = formalLog(root, 'wi');
    assert.deepEqual(endLog.written.map(row => [row.id, row.text, row.reason]), [[id, 'FORMAL_END', 'dispatch-ended']]);
    assert.deepEqual(endLog.consumed, []);
    assert.equal((await station.mailbox.message({ hub: 'demo', project: 'demo' }, id))?.status, 'failed');
    assert.equal((await station.mailbox.local({ kind: 'user' }).inbox()).some(row => row.notice === true), false);
    assert.deepEqual(prompts, []);
  }
});

test('a direct formal answer to a live step writes nothing to disk, while an ended step persists once or waits without a cell', async t => {
  const scope = { hub: 'demo', project: 'demo' };
  const live = await stepWorld(t, 'formal-live');
  live.station.hubs.set('demo', { root: live.root, guard: live.guard, projects: projects(), projectOf: () => undefined, turnLimits: () => ({}) } as never);
  await live.guard.open('wi_live', restartLane, {});
  await live.guard.apply('wi_live', { kind: 'step.started', step: 'fix', session: live.session.id });
  await live.station.sessions.resume(owner, { id: live.session.id, profile: { kind: 'step', env: {} } });

  const delivered = await live.station.mailbox.answer(scope, live.guard.get('wi_live'), 'LIVE_ANSWER', 'usr_root');
  assert.equal(delivered.delivered, true);
  assert.equal(delivered.disposition, 'delivered');
  assert.deepEqual(formalLog(live.root, 'wi_live'), { written: [], consumed: [] });
  assert.equal((await live.station.mailbox.message(scope, delivered.id))?.status, 'delivered');
  assert.deepEqual(live.prompts, ['LIVE_ANSWER']);

  const staleRun = live.guard.get('wi_live');
  await live.station.sessions.stop(owner, { id: live.session.id });
  const ended = await live.station.mailbox.answer(scope, staleRun, 'ENDED_ANSWER', 'usr_root');
  assert.equal(ended.delivered, false);
  assert.equal(ended.disposition, 'failed');
  assert.equal((await live.station.mailbox.message(scope, ended.id))?.status, 'failed');
  const endedLog = formalLog(live.root, 'wi_live');
  assert.deepEqual(endedLog.written.map(row => [row.id, row.text, row.reason]), [[ended.id, 'ENDED_ANSWER', 'dispatch-ended']]);
  assert.deepEqual(endedLog.consumed, []);
  assert.equal((await live.station.mailbox.local({ kind: 'user' }).inbox()).some(row => row.notice === true), false);

  const rstState = await mkdtemp(join(tmpdir(), 'station-formal-restarting-'));
  const rstAdapter: Adapter = { available: async () => true, async start() {
    return { async prompt() {}, async deliver() {}, async abort() {}, close() {} };
  } };
  const rstStation = stationServices({ state: rstState, workspace: rstState, adapters: { pi: rstAdapter, claude: rstAdapter } });
  const rstSession = rstStation.sessions.store.stage('pi', rstState, undefined, undefined, 'step').publish();
  const rstRoot = join(rstState, 'cell');
  const rstGuard: Guard = new Guard({ root: rstRoot, hub: 'demo', bus: rstStation.bus, slots: rstStation.slots,
    stepTimeoutMs: 60_000, stop: async (_, id, cause) => rstTools.close(id, cause), pendingwrites: { enqueue: async () => {} } });
  const rstTools = runTools({ root: rstRoot, hub: 'demo', guard: rstGuard, sessions: rstStation.sessions, mailbox: rstStation.mailbox });
  t.after(async () => {
    rstStation.sessions.stop(owner, { id: rstSession.id });
    await rstGuard.close();
    await rm(rstState, { recursive: true, force: true });
  });
  rstStation.hubs.set('demo', { root: rstRoot, guard: rstGuard, projects: projects(), projectOf: () => undefined, turnLimits: () => ({}) } as never);
  await rstGuard.open('wi_rst', restartLane, {});
  await rstGuard.apply('wi_rst', { kind: 'step.started', step: 'fix', session: rstSession.id });
  const beforeRestart = rstGuard.get('wi_rst');
  await rstGuard.apply('wi_rst', { kind: 'step.ended', session: rstSession.id, cause: 'station_restart' });
  const waiting = await rstStation.mailbox.answer(scope, beforeRestart, 'WAIT_RESTART', 'usr_root');
  assert.equal(waiting.disposition, 'resume');
  assert.equal((await rstStation.mailbox.message(scope, waiting.id))?.status, 'pending');
  assert.deepEqual(formalLog(rstRoot, 'wi_rst'), { written: [], consumed: [] });
  await rstGuard.apply('wi_rst', { kind: 'decision', action: 'next', target: 'review', why: 'move on' }, rstGuard.get('wi_rst'));
  const rstLog = formalLog(rstRoot, 'wi_rst');
  assert.deepEqual(rstLog.written.map(row => [row.id, row.text, row.reason]), [[waiting.id, 'WAIT_RESTART', 'dispatch-ended']]);
  assert.deepEqual(rstLog.consumed, []);
  assert.equal((await rstStation.mailbox.message(scope, waiting.id))?.status, 'failed');

  const noCell = await stepWorld(t, 'formal-nocell');
  await noCell.station.sessions.resume(owner, { id: noCell.session.id, profile: { kind: 'step', env: {} } });
  const missingRun = { wi: 'wi_nc', lane: restartLane, status: 'active', step: 'fix', round: 1, session: noCell.session.id };
  const deferred = await noCell.station.mailbox.answer(scope, missingRun, 'NO_CELL_ANSWER', 'usr_root');
  assert.equal(deferred.disposition, 'resume');
  assert.equal((await noCell.station.mailbox.message(scope, deferred.id))?.status, 'pending');
  assert.deepEqual(formalLog(noCell.root, 'wi_nc'), { written: [], consumed: [] });

  noCell.station.bindExecutionCell('demo', { root: noCell.root });
  await noCell.station.mailbox.recover();
  const afterBind = formalLog(noCell.root, 'wi_nc');
  assert.deepEqual(afterBind.written.map(row => [row.id, row.text, row.reason]), [[deferred.id, 'NO_CELL_ANSWER', 'dispatch-ended']]);
  assert.deepEqual(afterBind.consumed, []);
  assert.equal((await noCell.station.mailbox.message(scope, deferred.id))?.status, 'failed');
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
    assert.equal(recordOwnerAnswer(root, 'wi', { ...mail, wi: 'wi' }), false);
  }
  assert.equal(consumeOwnerAnswer(root, 'wi', 'consumed'), true);
  assert.equal(consumeOwnerAnswer(root, 'wi', 'consumed'), false);
  const beforeRecover = formalLog(root, 'wi');
  assert.deepEqual(beforeRecover.written.map(row => row.id), ['pending', 'consumed']);
  assert.deepEqual(beforeRecover.consumed, ['consumed']);
  await guard.recover();
  await guard.apply('wi', { kind: 'step.started', step: 'fix', session: session.id });
  await station.sessions.resume(owner, { id: session.id, profile: { kind: 'step', env: {} } });
  await station.mailbox.resume(session.id, 'formal');
  assert.deepEqual(prompts, []);
  assert.deepEqual(ownerAnswers(root, 'wi').map(a => a.state), ['pending', 'consumed']);
  const afterRecover = formalLog(root, 'wi');
  assert.deepEqual(afterRecover.written.map(row => row.id), ['pending', 'consumed']);
  assert.deepEqual(afterRecover.consumed, ['consumed']);
  for (const id of ['pending', 'consumed']) assert.equal((await station.mailbox.message({ hub: 'demo', project: 'demo' }, id))?.status, 'failed');

  const pendingMail = restartMail(session.id, 'already-recorded', 'ALREADY_RECORDED');
  await station.mailbox.hold(session.id);
  recordOwnerAnswer(root, 'wi', { ...pendingMail, wi: 'wi' });
  assert.equal(recordOwnerAnswer(root, 'wi', { ...pendingMail, wi: 'wi' }), false);
  await station.mailbox.ingest(pendingMail);
  assert.equal((await station.mailbox.message({ hub: 'demo', project: 'demo' }, 'already-recorded'))?.status, 'pending');
  await station.mailbox.resume(session.id, 'formal');
  assert.equal((await station.mailbox.message({ hub: 'demo', project: 'demo' }, 'already-recorded'))?.status, 'failed');
  assert.deepEqual(prompts, []);
  assert.deepEqual(formalLog(root, 'wi').written.map(row => row.id), ['pending', 'consumed', 'already-recorded']);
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

for (const [reason, outcome] of [
  ['claude-steer-not-ready', 'waits'], ['claude-self-started', 'waits'], ['pi-compacting', 'waits'],
  ['turn-busy', 'waits'], ['turn-starting', 'waits'], ['lifecycle', 'waits'],
  ['turn-stopping', 'waits'], ['turn-ended', 'waits'], ['session-busy', 'waits'],
  ['session-stopped', 'waits'], ['not-running', 'fails'], [undefined, 'fails'],
] as const) {
  test(`a letter to an ordinary session refused with ${reason ?? 'no reason'} ${outcome}, whatever the words say`, async t => {
    const state = await mkdtemp(join(tmpdir(), 'station-refused-'));
    const prompts: string[] = [];
    const adapter: Adapter = { available: async () => true, async start({ onEvent }) {
      return { async prompt(text) { prompts.push(text); onEvent({ type: 'agent_start' });
        onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } }); onEvent({ type: 'agent_settled' }); },
      async abort() {}, close() {} };
    } };
    const { sessions, mailbox } = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
    const [reader, writer] = [await sessions.start(owner, { cwd: state, harness: 'pi' }), await sessions.start(owner, { cwd: state, harness: 'pi' })];
    t.after(async () => {
      for (const { id } of [reader, writer]) await sessions.stop(owner, { id });
      await rm(state, { recursive: true, force: true });
    });
    const box = mailbox.local({ kind: 'agent', address: `session:${writer.id}` });
    const refused = failure(409, 'session-busy: Session is not running.', { accepted: false, ...(reason && { reason }) });
    const gone = Promise.reject(refused);
    gone.catch(() => {});
    for (const [text, answer, waits] of [
      ['thrown', async () => { throw refused; }, outcome === 'waits'],
      ['refused before it was written', () => ({ outcome: 'accepted', turn: { submitted: gone } }), reason === 'session-stopped'],
      ...(reason === 'session-busy' || reason === 'lifecycle' ? [['deferred', () => ({ outcome: 'deferred', reason }), true] as const] : []),
      ...(outcome === 'fails' ? [['answered', () => ({ outcome: 'refused', reason: reason ?? 'refused', detail: refused.detail }), false] as const] : []),
    ] as const) {
      const admit = t.mock.method(sessions, 'admit', answer as never);
      const subscribed = t.mock.method(sessions, 'onAvailable', () => () => {});
      const sent = await box.send({ to: `session:${reader.id}`, text });
      assert.deepEqual([sent.state, subscribed.mock.callCount()], waits ? ['pending', 1] : ['failed', 0], text);
      admit.mock.restore();
      subscribed.mock.restore();
      for (let i = 0; i < 2; i++) await mailbox.flush(`session:${reader.id}`);
      assert.equal(prompts.filter(prompt => prompt.startsWith(`[local message id=${sent.id} `)).length, waits ? 1 : 0, `${text}: sent once or never`);
      assert.equal((await box.inbox()).filter(row => row.id === `failure:${sent.id}`).length, waits ? 0 : 1, 'its writer is told of a letter that was not delivered');
    }
  });
}

async function boundTo(t: TestContext, hubs: [string, string[]][]) {
  const state = await mkdtemp(join(tmpdir(), 'station-bound-'));
  const prompts: string[] = [];
  const adapter: Adapter = { available: async () => true, async start({ onEvent }) {
    return { async prompt(text) { prompts.push(text); onEvent({ type: 'agent_start' });
      onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } }); onEvent({ type: 'agent_settled' }); },
    async deliver(text) { prompts.push(text); }, async abort() {}, close() {} };
  } };
  const station = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const connections = hubs.map(([profile, names]) => {
    const connection = connect(engine(join(state, profile), 'claude', [], profile, names, state), station as never, new TokenRegistry(), new TaskSlots(station.slots), { env: {} });
    for (const name of names) connection.projects.rows.set(name, { driver: { stop() {} } } as never);
    station.hubs.set(profile, connection as never);
    return connection;
  });
  t.after(async () => {
    await Promise.all(connections.map(connection => connection.stop()));
    for (const id of station.sessions.hosts.keys()) station.sessions.stop(owner, { id });
    await rm(state, { recursive: true, force: true });
  });
  return { state, station, prompts, async start(input: Record<string, unknown> = {}) {
    const { id } = await station.sessions.start(owner, { cwd: state, harness: 'pi', ...input });
    station.sessions.store.sessions.get(id)!.title = 'chat';
    return id;
  } };
}

const splits: [string, [string, string[]][]][] = [['one AIHub', [['default', ['api', 'web']]]], ['two AIHubs', [['default', ['api']], ['gmi', ['web']]]]];

test("a ticket butler of a workspace's second AIHub gets its letters", async t => {
  for (const hubs of [splits[1]![1], splits[1]![1].toReversed()]) {
    const { station, prompts, start } = await boundTo(t, hubs);
    const sessionId = await start({ profile: { kind: 'interactive', env: { PF_BUTLER_TOKEN: 'fixture' } }, butler: { cell: 'gmi', project: 'web', wi: 'wi_b', generation: 1 } });
    const { guard, projects } = station.hubs.get('gmi')!;
    projects.tickets!.set('web', new Map([['wi_b', { view: () => ({ sessionId }), attach: async () => sessionId, letters() {}, stop() {} }]]) as never);
    await guard.open('wi_b', { project: 'web', slug: 'web#3', repos: [], header: { lane: 'lane', steps: [{ id: 'build', run: 'session', brief: 'build.md' }] } } as never, {});
    const scope = { hub: 'gmi', project: 'web' };
    await station.mailbox.ingest({ id: 'letter-1', from: 'session:11111111-1111-4111-8111-111111111111', to: 'butler:gmi/web', text: 'the step says hi',
      at: new Date().toISOString(), read: false, status: 'pending', ...scope, scope, ref: { wi: 'wi_b' }, source: 'agent' });
    for (let i = 0; i < 50 && !prompts.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(prompts.some(prompt => prompt.includes('the step says hi')), true, hubs.map(([hub]) => hub).join());
  }
});

test('the butlers of every project of a workspace write to its sessions', async t => {
  for (const [label, hubs] of splits) {
    const { state, station, start } = await boundTo(t, hubs);
    await mkdir(join(state, 'elsewhere'));
    const chat = await start(), away = await start({ cwd: join(state, 'elsewhere') }), ended = await start({ profile: { kind: 'step', env: {} } });
    for (const [hub, names] of hubs) for (const project of names) {
      const write = (id: string) => station.mailbox.for({ kind: 'butler', wi: 'wi_b' }, { hub, project }).send(`butler:${hub}/${project}`, `session:${id}`, { text: 'x' });
      assert.ok((await write(chat)).id, `${label}: ${project}`);
      for (const id of [away, ended]) await assert.rejects(write(id), { code: 'AUTH-403' });
    }
  }
});

test('a letter to butler that names no ticket names no project when the workspace has several', async t => {
  const send = executionRoutes.find(route => route.method === 'POST' && route.path === socket.msgSend.path)!;
  for (const [label, hubs, project] of [['one project', [['default', ['api']]], 'api'], ...splits] as [string, [string, string[]][], string?][]) {
    const { station, start } = await boundTo(t, hubs);
    const id = await start();
    const letter = async (body: Record<string, unknown>) => {
      await send.handler({ services: station, connection: () => station.hubs.get('default')! } as never)({ params: {}, rawQuery: '', identity: { kind: 'user', profile: '' },
        headers: { 'x-pf-station-session': id }, body: Buffer.from(JSON.stringify({ to: 'butler', ...body })), hub: { profile: 'default' }, signal: new AbortController().signal } as unknown as RouteRequest);
      return (await station.mailbox.local({ kind: 'user' }).inbox()).find(({ text }) => text === body.text);
    };
    const sent = await letter({ text: 'no ticket' });
    assert.deepEqual([sent?.to, sent?.project], ['user:owner@localhost', project], label);
    assert.equal(JSON.stringify(station.mailbox.rounds()).includes('no ticket'), true, label);
    assert.equal((await letter({ text: 'named', project: 'api' }))?.project, 'api', label);
  }
});
