import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { topics } from '@polyforge/events';
import { Guard, memberMailboxPort, candidatePicks, productionSteps, runTools } from '@polyforge/execution';
import { DeliveryRefused, type Adapter, type TurnLimits } from '@polyforge/session/service';
import { PfError } from '@polyforge/kernel';
import { owner, stationServices } from '../../src/services.ts';

type Harness = 'pi' | 'claude' | 'antigravity';
type PromptRecord = { id: string; step?: string; env?: Record<string, string | undefined>; text: string };
type StartRecord = { id: string; step?: string; harness: Harness; env?: Record<string, string | undefined> };
type DeliverRecord = { id: string; text: string; mode?: string };
type HeldTurn = { id: string; step?: string; text: string; release(): void };

const tick = (ms = 5) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await tick(5);
  }
  assert.fail(`missing ${what}`);
}

const laneSteps = [
  { id: 'alpha', run: 'session', brief: 'alpha.md' },
  { id: 'beta', run: 'session', brief: 'beta.md' },
  { id: 'gamma', run: 'session', brief: 'gamma.md', access: { network: 'open' } },
  { id: 'sync', run: 'tool:sync' },
] as const;

const stepModels: Record<string, string> = {
  alpha: 'pi:vendor/model-a',
  beta: 'claude:model-b',
  gamma: 'antigravity:gemini-4-neon-low',
};

async function world(t: TestContext, options: {
  limits?: TurnLimits;
  hold?: (turn: { step?: string; text: string }) => boolean;
  holdStart?: (env: Record<string, string | undefined> | undefined) => boolean;
  startError?: (step?: string) => string | undefined;
  deliverRefuse?: (input: { id: string; step?: string; text: string }) => boolean;
  beforeSettle?: (id: string, step: string | undefined, emit: (event: Record<string, unknown>) => void) => void;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'station-wake-'));
  const state = join(root, 'state');
  const cellRoot = join(root, 'cells');
  await mkdir(state, { recursive: true });
  const prompts: PromptRecord[] = [];
  const starts: StartRecord[] = [];
  const delivers: DeliverRecord[] = [];
  const closed: string[] = [];
  const held: HeldTurn[] = [];
  const emitters = new Map<string, (event: Record<string, unknown>) => void>();
  const startGates = new Map<string, PromiseWithResolvers<void>>();
  let startHeld = false;
  let sessionStep = new Map<string, string | undefined>();
  const makeAdapter = (harness: Harness): Adapter => ({
    available: async () => true,
    async start(input) {
      const id = input.id!;
      const env = input.dispatch?.env ?? input.env;
      const step = env?.PF_STEP;
      starts.push({ id, ...(step && { step }), harness, ...(env && { env }) });
      if (options.holdStart && !startHeld && options.holdStart(env)) {
        startHeld = true;
        const gate = Promise.withResolvers<void>();
        startGates.set(id, gate);
        await gate.promise;
      }
      const fail = step && options.startError?.(step);
      if (fail) throw new PfError('', fail);
      sessionStep.set(id, step);
      emitters.set(id, input.onEvent);
      return {
        async prompt(text, _images, turnToken) {
          prompts.push({ id, ...(step && { step }), ...(env && { env }), text });
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          options.beforeSettle?.(id, step, input.onEvent);
          if (options.hold?.({ step, text })) {
            const gate = Promise.withResolvers<void>();
            held.push({ id, ...(step && { step }), text, release: () => {
              input.onEvent({ type: 'agent_settled' });
              gate.resolve();
            } });
            return;
          }
          input.onEvent({ type: 'agent_settled', ...(turnToken ? {} : {}) });
        },
        async deliver(text, mode) {
          delivers.push({ id, text, ...(mode && { mode }) });
          if (options.deliverRefuse?.({ id, step: sessionStep.get(id), text })) throw new DeliveryRefused('turn-busy', 'busy');
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        },
        async abort() {},
        close() { closed.push(id); },
      };
    },
  });
  const station = stationServices({
    state, workspace: root,
    adapters: { pi: makeAdapter('pi'), claude: makeAdapter('claude'), antigravity: makeAdapter('antigravity') },
    ...(options.limits ? { limits: options.limits } : {}),
  });
  const butler = await station.sessions.start(owner, {
    cwd: root, harness: 'pi',
    profile: { kind: 'interactive' as const, env: { PF_BUTLER_TOKEN: 'fixture' } },
    butler: { cell: 'demo', project: 'demo', wi: 'wi1', generation: 1, book: 'a'.repeat(64) },
  });
  const guard = new Guard({
    root: cellRoot, hub: 'demo', bus: station.bus, slots: station.slots, stepTimeoutMs: 60_000,
    stop: async (_, id, cause) => { await tools?.close(id, cause); },
    pendingwrites: { async enqueue() {} },
    sessionMessages: id => station.sessions.store.history(id, Infinity).messages,
  });
  const candidate = (name: string | undefined) => {
    const picks = candidatePicks(name ?? '');
    if (!picks) throw new Error(`Invalid session model candidate: ${name}`);
    return picks;
  };
  let tools: ReturnType<typeof runTools>;
  tools = runTools({
    root: cellRoot, hub: 'demo', guard, sessions: station.sessions, mailbox: station.mailbox,
    dispatch: () => ({ env: {}, revoke() {} }),
    candidate,
    cancel: async () => {},
    stepServices: productionSteps({ root: cellRoot, guard, hub: { workItemNotes: async () => [] } as never, message: async () => undefined, envDeploy: (() => {}) as never }),
    memberFailed: failure => { station.bus.publish(topics.run('demo', failure.wi), 'member.failed', failure); },
  });
  const port = memberMailboxPort({
    runs: () => guard.list(),
    members: wi => guard.members(wi),
    startedStep: (wi, session) => {
      const change = guard.ledger(wi).findLast(({ change }) => change.kind === 'step.started' && change.session === session)?.change;
      return change?.kind === 'step.started' ? change.step : undefined;
    },
    butlerSession: () => butler.id,
    logicalButler: project => `butler:demo/${project}` as const,
  });
  const projects = {
    rows: new Map(),
    rowFor: (project: string, wi?: string) => wi === 'wi1' && project === 'demo' ? { view: () => ({ sessionId: butler.id }) } : undefined,
  };
  station.hubs.set('demo', {
    root: cellRoot, hub: 'demo', machine: 'm', guard, tools, memberMailbox: port, projects,
    turnLimits: () => ({ silenceWindowMs: 600_000, stepTimeoutMs: 0, stallWindowMs: -1 }),
    projectOf: () => 'demo', directory: () => ({ cell: 'demo', mappings: [], executions: [], butlers: [] }),
    activityRows: () => [], client: {}, network: () => undefined,
  } as never);
  station.bindExecutionCell('demo', { root: cellRoot, guard });
  const laneDir = join(cellRoot, 'wi1', 'lane');
  await mkdir(laneDir, { recursive: true });
  await writeFile(join(laneDir, 'LANE.md'), '# alpha-lane\n\n## 硬底线\nnone\n');
  await writeFile(join(laneDir, 'alpha.md'), '# Alpha：写实现\n');
  await writeFile(join(laneDir, 'beta.md'), '# Beta：独立检查\n');
  await writeFile(join(laneDir, 'gamma.md'), '# Gamma：补充验证\n');
  await guard.open('wi1', { project: 'demo', repos: [], header: { lane: 'alpha-lane', steps: [...laneSteps] } as never } as never,
    { step: Object.fromEntries(Object.entries(stepModels).map(([step, model]) => [step, { models: [model] }])) } as never);
  t.after(async () => {
    await guard.close().catch(() => {});
    for (const id of [...station.sessions.hosts.keys()]) await station.sessions.stop(owner, { id }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const fixed = (step: string) => guard.members('wi1').agents[step]!;
  const butlerBox = () => station.mailbox.local({ kind: 'butler', address: `session:${butler.id}` });
  async function sendButler(step: string, text: string) {
    return butlerBox().send({ to: `agent:${fixed(step)}@localhost`, text, workItem: 'wi1', scope: { hub: 'demo', project: 'demo' } });
  }
  async function sendStep(from: string, toStep: string, text: string) {
    const box = station.mailbox.local({ kind: 'step', address: `session:${fixed(from)}` });
    return box.send({ to: `agent:${fixed(toStep)}@localhost`, text, workItem: 'wi1', ref: { wi: 'wi1' }, scope: { hub: 'demo', project: 'demo' } });
  }
  return { root, state, cellRoot, station, guard, tools, butler, port, prompts, starts, delivers, closed, held, emitters, startGates, fixed, sendButler, sendStep, butlerBox };
}

for (const pick of [
  { step: 'alpha', harness: 'pi' },
  { step: 'beta', harness: 'claude' },
  { step: 'gamma', harness: 'antigravity' },
] as const) {
  test(`a member letter wakes a sleeping ${pick.harness} step once with round zero and its wake brief`, async t => {
    const w = await world(t);
    const sent = await w.sendButler(pick.step, `hello ${pick.harness}`);
    assert.equal(sent.state, 'pending');
    await until(async () => (await w.butlerBox().status(sent.id)).state === 'delivered', 'letter delivered');
    const started = w.starts.filter(s => s.step === pick.step);
    assert.equal(started.length, 1);
    assert.equal(started[0]!.harness, pick.harness);
    assert.equal(started[0]!.env?.PF_ROUND, '0');
    const prompts = w.prompts.filter(p => p.step === pick.step);
    assert.ok(prompts.length >= 1);
    assert.ok(prompts[0]!.text.startsWith('还没正式轮到你，是 butler 的消息叫醒了你。'));
    assert.ok(prompts[0]!.text.includes('## 地址簿'));
    assert.ok(prompts.some(p => p.text.includes(`hello ${pick.harness}`)));
    await until(() => w.guard.members('wi1').woken[pick.step]?.live === false, 'woken step exits after its reply');
  });
}

test('two letters arriving together start one session and both reach the step', async t => {
  const w = await world(t);
  const [first, second] = await Promise.all([
    w.sendButler('beta', 'first letter'),
    w.sendStep('alpha', 'beta', 'second letter'),
  ]);
  await until(async () => (await w.butlerBox().status(first.id)).state === 'delivered' &&
    (await w.station.mailbox.local({ kind: 'step', address: `session:${w.fixed('alpha')}` }).status(second.id)).state === 'delivered',
  'both letters delivered');
  assert.equal(w.starts.filter(s => s.step === 'beta').length, 1);
  const texts = w.prompts.filter(p => p.step === 'beta').map(p => p.text).join('\n');
  assert.ok(texts.includes('first letter'));
  assert.ok(texts.includes('second letter'));
});

test('dispatching an awake woken step promotes its session and keeps the notice working', async t => {
  const w = await world(t, { hold: turn => turn.step === 'beta' && turn.text.startsWith('还没正式轮到你') });
  const promote = t.mock.method(w.station.sessions, 'promote');
  await w.sendButler('beta', 'wake up');
  await until(() => w.held.length === 1, 'woken turn running');
  const awake = w.guard.members('wi1').woken.beta!.session;
  const started = w.starts.filter(s => s.step === 'beta').length;
  const dispatched = await w.tools.call(owner, '/agent/start', { role: 'step', wi: 'wi1', step: 'beta', context: '核对 F1' });
  assert.deepEqual(dispatched, { session: awake, step: 'beta', round: 1 });
  assert.equal(w.starts.filter(s => s.step === 'beta').length, started);
  assert.deepEqual(w.guard.view(awake), { wi: 'wi1', step: 'beta', round: 1, session: awake });
  assert.equal(w.guard.members('wi1').woken.beta, undefined);
  assert.equal(promote.mock.callCount(), 1);
  assert.ok(w.delivers.some(row => row.id === awake && /正式轮次 1/.test(row.text) && /当前步骤 beta/.test(row.text) && /核对 F1/.test(row.text)));
  w.held[0]!.release();
});

test('a current step reply waits while another member is awake and ends once when none can wake it', async t => {
  const w = await world(t, { hold: turn => turn.step === 'beta' || (turn.step === 'alpha' && turn.text.includes('wi1 · alpha@1')) });
  const started = w.tools.call(owner, '/agent/start', { role: 'step', wi: 'wi1', step: 'alpha' });
  await until(() => w.held.some(turn => turn.step === 'alpha'), 'alpha current turn running');
  await w.sendButler('beta', 'review this');
  await until(() => w.held.some(turn => turn.step === 'beta'), 'beta woken turn running');
  assert.deepEqual(await started, { session: w.guard.get('wi1').session, step: 'alpha', round: 1 });
  // Finish alpha's reply while beta is still replying: alpha must stay alive.
  w.held.find(turn => turn.step === 'alpha')!.release();
  await tick(30);
  assert.equal(w.guard.ledger('wi1').filter(e => e.change.kind === 'step.ended' && e.change.session === w.guard.get('wi1').session).length, 0);
  const alphaSession = w.guard.get('wi1').session!;
  assert.equal(w.station.sessions.hosts.has(alphaSession), true);
  // Beta finishes; nobody remains to wake alpha, so it ends exactly once.
  for (const turn of w.held.filter(turn => turn.step === 'beta')) turn.release();
  await until(() => w.guard.ledger('wi1').filter(e => e.change.kind === 'step.ended' && e.change.session === alphaSession).length === 1, 'alpha ended once');
  await tick(40);
  assert.equal(w.guard.ledger('wi1').filter(e => e.change.kind === 'step.ended' && e.change.session === alphaSession).length, 1);
});

test('a serial ticket with no other member still ends its step once after the reply', async t => {
  const w = await world(t);
  const dispatched = await w.tools.call(owner, '/agent/start', { role: 'step', wi: 'wi1', step: 'alpha' }) as { session: string };
  await until(() => w.guard.ledger('wi1').filter(e => e.change.kind === 'step.ended' && e.change.session === dispatched.session).length === 1, 'alpha ended once');
  await tick(30);
  assert.equal(w.guard.ledger('wi1').filter(e => e.change.kind === 'step.ended').length, 1);
});

test('a step with a running background task waits for the task to finish', async t => {
  const w = await world(t, {
    beforeSettle: (id, step, emit) => {
      if (step !== 'alpha') return;
      emit({ type: 'background_task', taskId: 'bg-1', kind: 'bash', label: 'build', status: 'running' });
    },
  });
  const dispatched = await w.tools.call(owner, '/agent/start', { role: 'step', wi: 'wi1', step: 'alpha' }) as { session: string };
  await until(() => w.prompts.some(p => p.step === 'alpha'), 'alpha prompt');
  await tick(30);
  assert.equal(w.guard.ledger('wi1').filter(e => e.change.kind === 'step.ended' && e.change.session === dispatched.session).length, 0);
  assert.equal(w.station.sessions.hosts.get(dispatched.session)?.status().background, 1);
  w.emitters.get(dispatched.session)!({ type: 'background_task', taskId: 'bg-1', kind: 'bash', label: 'build', status: 'completed' });
  await until(() => w.guard.ledger('wi1').filter(e => e.change.kind === 'step.ended').length === 1, 'alpha ended after background');
});

test('no available model fails the letter, notifies the sender and publishes member.failed', async t => {
  const w = await world(t, { startError: step => step === 'beta' ? '没有可用模型' : undefined });
  const failed: unknown[] = [];
  w.station.bus.subscribe([topics.run('demo', 'wi1')], null, event => { if (!('reset' in event) && event.kind === 'member.failed') failed.push(event.data); });
  const sent = await w.sendButler('beta', 'wake without model');
  await until(async () => (await w.butlerBox().status(sent.id)).state === 'failed', 'letter failed');
  const status = await w.butlerBox().status(sent.id);
  assert.match(status.reason ?? '', /没有可用模型/);
  const notices = (await w.butlerBox().inbox()).filter(row => row.notice === true && row.id === `failure:${sent.id}`);
  assert.equal(notices.length, 1);
  assert.equal(failed.length, 1);
  assert.equal((failed[0] as { step?: string }).step, 'beta');
  assert.match((failed[0] as { reason?: string }).reason ?? '', /没有可用模型/);
});

test('a wake waits for a job slot and delivers once one is available', async t => {
  const w = await world(t);
  w.guard.slots.setMax('job', 1);
  await w.guard.slots.acquire('job', 'demo/other');
  const sent = await w.sendButler('beta', 'wait for slot');
  await tick(40);
  assert.equal(w.starts.filter(s => s.step === 'beta').length, 0);
  assert.equal((await w.butlerBox().status(sent.id)).state, 'pending');
  w.guard.slots.release('job', 'demo/other');
  await until(async () => (await w.butlerBox().status(sent.id)).state === 'delivered', 'delivered after slot');
  assert.equal(w.starts.filter(s => s.step === 'beta').length, 1);
});

test('parking while a wake starts leaves the letter pending and the ticket usable', async t => {
  const w = await world(t, { holdStart: env => env?.PF_STEP === 'beta' });
  const sent = await w.sendButler('beta', 'parked during wake');
  await until(() => w.startGates.size === 1, 'wake start waiting');
  const paused = await Promise.race([w.tools.pause('wi1'), tick(500).then(() => 'HANG' as const)]);
  assert.notEqual(paused, 'HANG');
  for (const gate of w.startGates.values()) gate.resolve();
  await tick(60);
  assert.equal((await w.butlerBox().status(sent.id)).state, 'pending');
  assert.equal(w.guard.members('wi1').woken.beta?.live ?? false, false);
  await w.tools.resume('wi1');
  await until(async () => (await w.butlerBox().status(sent.id)).state === 'delivered', 'delivered after resume');
  assert.equal(w.starts.filter(s => s.step === 'beta').length, 2);
});

test('tool start stops awake members, queues mail during the tool and wakes after tool.done', async t => {
  const w = await world(t, { hold: turn => turn.step === 'beta' });
  await w.sendButler('beta', 'before tool');
  await until(() => w.guard.members('wi1').woken.beta?.live === true, 'beta woken');
  const woken = w.guard.members('wi1').woken.beta!.session;
  await w.guard.apply('wi1', { kind: 'tool.started', tool: 'sync', step: 'sync' });
  await until(() => !w.station.sessions.hosts.has(woken), 'beta stopped by tool');
  assert.equal(w.guard.members('wi1').woken.beta?.live, false);
  const sent = await w.sendButler('beta', 'during tool');
  await tick(40);
  assert.equal(w.starts.filter(s => s.step === 'beta').length, 1);
  assert.equal((await w.butlerBox().status(sent.id)).state, 'pending');
  await w.guard.apply('wi1', { kind: 'tool.done', tool: 'sync' });
  await until(async () => (await w.butlerBox().status(sent.id)).state === 'delivered', 'delivered after tool');
  assert.equal(w.starts.filter(s => s.step === 'beta').length, 2);
});

test('pf run stop stops awake members and a new letter still wakes the step', async t => {
  const w = await world(t, { hold: turn => turn.step === 'beta' });
  await w.sendButler('beta', 'first wake');
  await until(() => w.guard.members('wi1').woken.beta?.live === true, 'beta woken');
  const first = w.guard.members('wi1').woken.beta!.session;
  await w.tools.call(owner, '/run/stop', { wi: 'wi1' });
  await until(() => !w.station.sessions.hosts.has(first), 'beta stopped');
  assert.equal(w.guard.members('wi1').woken.beta?.live, false);
  const sent = await w.sendButler('beta', 'after stop');
  await until(async () => (await w.butlerBox().status(sent.id)).state === 'delivered', 'delivered after stop');
  assert.equal(w.starts.filter(s => s.step === 'beta').length, 2);
});

test('an ended ticket fails ordinary fixed-address mail instead of queueing it', async t => {
  const w = await world(t);
  const run = w.guard.get('wi1');
  await w.guard.apply('wi1', { kind: 'decision', action: 'fail', why: 'done' }, run);
  const sent = await w.sendButler('beta', 'after ticket end');
  assert.equal(sent.state, 'failed');
  assert.equal((await w.butlerBox().status(sent.id)).reason, 'ticket-ended');
});

test('parking, cancelling and completing a ticket stop every awake member', async t => {
  for (const action of ['park', 'cancel', 'done'] as const) {
    const w = await world(t, { hold: turn => turn.step === 'beta' || turn.step === 'gamma' });
    await w.sendButler('beta', `beta ${action}`);
    await w.sendButler('gamma', `gamma ${action}`);
    await until(() => w.guard.members('wi1').woken.beta?.live === true && w.guard.members('wi1').woken.gamma?.live === true, 'both woken');
    const sessions = [w.guard.members('wi1').woken.beta!.session, w.guard.members('wi1').woken.gamma!.session];
    if (action === 'park') await w.tools.pause('wi1');
    else if (action === 'cancel') await w.tools.cancel('wi1');
    else await w.guard.apply('wi1', { kind: 'decision', action: 'done', why: 'done' }, w.guard.get('wi1'));
    await until(() => sessions.every(id => !w.station.sessions.hosts.has(id)), `${action} stops members`);
    const members = w.guard.members('wi1');
    assert.equal(members.woken.beta?.live, false);
    assert.equal(members.woken.gamma?.live, false);
  }
});

test('a deferred delivery keeps its not-yet-turn preface once', async t => {
  let refuse = true;
  const w = await world(t, {
    hold: turn => turn.step === 'alpha',
    deliverRefuse: ({ step, text }) => refuse && step === 'alpha' && text.includes('delayed preface'),
  });
  const started = await w.tools.call(owner, '/agent/start', { role: 'step', wi: 'wi1', step: 'alpha' }) as { session: string };
  const session = started.session;
  const sent = await w.sendButler('alpha', 'delayed preface');
  assert.equal(sent.state, 'pending');
  await w.station.mailbox.resume(session, 'ordinary', undefined, '还没轮到你');
  assert.equal((await w.butlerBox().status(sent.id)).state, 'pending');
  refuse = false;
  w.held.find(turn => turn.step === 'alpha')!.release();
  await until(async () => (await w.butlerBox().status(sent.id)).state === 'delivered', 'delivered after preface deferral');
  const texts = [...w.prompts.map(p => p.text), ...w.delivers.map(d => d.text)].filter(text => text.includes('delayed preface'));
  assert.ok(texts.length >= 1);
  const text = texts.at(-1)!;
  assert.ok(text.includes('还没轮到你\ndelayed') || text.includes('还没轮到你\n[local message'), text);
  assert.equal((text.match(/还没轮到你/g) ?? []).length, 1);
});

test('ticket butler identity stays on its session address while fixed-address mail reaches the session inbox', async t => {
  const w = await world(t, { hold: turn => turn.step === 'beta' });
  const sent = await w.sendButler('beta', 'from butler identity');
  assert.equal(sent.from, `session:${w.butler.id}`);
  assert.equal(w.port.fixedStep!(w.butler.id), undefined);
  const fixedButler = w.guard.members('wi1').butler;
  const toFixed = await w.station.mailbox.local({ kind: 'user' }).send({
    to: `agent:${fixedButler}@localhost`, text: 'to fixed butler', workItem: 'wi1', scope: { hub: 'demo', project: 'demo' },
  });
  await until(async () => (await w.station.mailbox.local({ kind: 'user' }).status(toFixed.id)).state === 'delivered', 'fixed butler mail delivered');
  assert.equal((await w.station.mailbox.local({ kind: 'agent', address: `agent:${fixedButler}@localhost` }).inbox()).length, 0);
  assert.ok((await w.butlerBox().inbox()).some(row => row.id === toFixed.id));
});

test('queued mail survives a station restart and is delivered after a member wakes the step', async t => {
  const w = await world(t);
  const queued = await w.station.mailbox.local({ kind: 'user' }).send({
    to: `agent:${w.fixed('beta')}@localhost`, text: 'owner queued before restart',
    ref: { wi: 'wi1' }, scope: { hub: 'demo', project: 'demo' },
  });
  assert.equal(queued.state, 'pending');
  assert.equal(w.starts.filter(s => s.step === 'beta').length, 0);

  const station2 = stationServices({ state: w.state, workspace: w.root, adapters: { pi: makeSimple(), claude: makeSimple() } });
  const starts: string[] = [];
  function makeSimple(): Adapter {
    return {
      available: async () => true,
      async start(input) {
        starts.push(String(input.dispatch?.env?.PF_STEP ?? ''));
        return {
          async prompt(text) {
            input.onEvent({ type: 'agent_start' });
            input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
            input.onEvent({ type: 'agent_settled' });
          },
          async deliver(text) { input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } }); },
          async abort() {}, close() {},
        };
      },
    };
  }
  const guard2 = new Guard({
    root: w.cellRoot, hub: 'demo', bus: station2.bus, slots: station2.slots, stepTimeoutMs: 60_000,
    stop: async (_, id, cause) => { await tools2?.close(id, cause); },
    pendingwrites: { async enqueue() {} },
    sessionMessages: id => station2.sessions.store.history(id, Infinity).messages,
  });
  let tools2: ReturnType<typeof runTools>;
  tools2 = runTools({
    root: w.cellRoot, hub: 'demo', guard: guard2, sessions: station2.sessions, mailbox: station2.mailbox,
    dispatch: () => ({ env: {}, revoke() {} }), candidate: name => candidatePicks(name ?? '')!,
    memberFailed: failure => { station2.bus.publish(topics.run('demo', failure.wi), 'member.failed', failure); },
  });
  const butler2 = await station2.sessions.start(owner, {
    cwd: w.root, harness: 'pi', profile: { kind: 'interactive' as const, env: { PF_BUTLER_TOKEN: 'fixture-2' } },
    butler: { cell: 'demo', project: 'demo', wi: 'wi1', generation: 2, book: 'b'.repeat(64) },
  });
  const projects2 = { rows: new Map(), rowFor: (_p: string, wi?: string) => wi === 'wi1' ? { view: () => ({ sessionId: butler2.id }) } : undefined };
  station2.hubs.set('demo', {
    root: w.cellRoot, hub: 'demo', machine: 'm', guard: guard2, tools: tools2, projects: projects2,
    turnLimits: () => ({ silenceWindowMs: 600_000, stepTimeoutMs: 0, stallWindowMs: -1 }),
    projectOf: () => 'demo', directory: () => ({ cell: 'demo', mappings: [], executions: [], butlers: [] }),
    activityRows: () => [], client: {}, network: () => undefined,
  } as never);
  t.after(async () => {
    await guard2.close().catch(() => {});
    for (const id of [...station2.sessions.hosts.keys()]) await station2.sessions.stop(owner, { id }).catch(() => {});
  });
  await guard2.recover();
  await station2.mailbox.recover();
  const user2 = station2.mailbox.local({ kind: 'user' });
  assert.equal((await user2.status(queued.id)).state, 'pending');
  assert.equal(starts.filter(step => step === 'beta').length, 0);
  const wake = await station2.mailbox.local({ kind: 'butler', address: `session:${butler2.id}` }).send({
    to: `agent:${guard2.members('wi1').agents.beta}@localhost`, text: 'wake after restart', workItem: 'wi1', scope: { hub: 'demo', project: 'demo' },
  });
  await until(async () => (await user2.status(queued.id)).state === 'delivered', 'queued letter delivered after restart');
  await until(async () => (await station2.mailbox.local({ kind: 'butler', address: `session:${butler2.id}` }).status(wake.id)).state === 'delivered', 'wake letter delivered');
});

test('a woken member can read step state but cannot hand off or write memory, and its timeout reaches the ticket topic', async t => {
  const w = await world(t, { hold: turn => turn.step === 'beta', limits: { stepTimeoutMs: 80, silenceWindowMs: 600_000, stallWindowMs: -1 } });
  const events: { kind: string; data: unknown }[] = [];
  w.station.bus.subscribe([topics.run('demo', 'wi1')], null, event => { if (!('reset' in event)) events.push({ kind: event.kind, data: event.data }); });
  await w.sendButler('beta', 'review the patch');
  await until(() => w.held.some(turn => turn.step === 'beta'), 'beta turn running');
  const session = w.guard.members('wi1').woken.beta!.session;
  const principal = { kind: 'step' as const, wi: 'wi1', session };
  await assert.rejects(w.tools.call(principal, '/step/handoff', { status: 'done', body: 'done' }, new AbortController().signal), /还没轮到 beta/);
  await assert.rejects(w.tools.stepCall(principal, { verb: 'remember', args: {} }), /还没轮到 beta/);
  const notes = await w.tools.stepCall(principal, { verb: 'note.list', args: {} });
  assert.ok(notes !== undefined);
  assert.equal(w.guard.ledger('wi1').some(entry => entry.change.kind === 'step.handed_off'), false);
  await until(() => events.some(event => event.kind === 'member.failed'), 'member timeout reported to ticket');
  const overtime = events.find(event => event.kind === 'step.overtime');
  assert.ok(overtime);
  assert.equal((overtime.data as { step?: string }).step, 'beta');
  assert.equal(w.guard.members('wi1').woken.beta?.live, false);
  await until(() => !w.station.sessions.hosts.has(session), 'timed out woken session closed');
});
