import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { executionPages } from '../../src/faces/execution.ts';
import { signedIn } from '../faces/accounts-page.ts';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { topics } from '@polyforge/events';
import { candidatePicks, reasonCode, socket } from '@polyforge/contract';
import { Guard, memberMailboxPort, productionSteps, runTools } from '@polyforge/execution';
import { createAcpAdapter, DeliveryRefused, type Adapter, type TurnLimits } from '@polyforge/session/host';
import { failure, PfError } from '@polyforge/kernel';
import { owner, stationServices } from '../../src/services.ts';
import { wiredServices } from './wired.ts';
import { executionRoutes } from '../../src/engine/routes.ts';
import { localAction } from '@polyforge/messaging/host';
import { stationLocalContext } from '../../src/local.ts';

type Harness = 'pi' | 'claude' | 'antigravity';
type PromptRecord = { id: string; step?: string; env?: Record<string, string | undefined>; text: string };
type StartRecord = { id: string; step?: string; harness: Harness; env?: Record<string, string | undefined> };
type DeliverRecord = { id: string; text: string; mode?: string };
type HeldTurn = { id: string; step?: string; text: string; release(): void };

const tick = (ms = 5) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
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
  gamma: 'antigravity:acp-fixture-model',
};

async function world(t: TestContext, options: {
  oldWorkspace?: 'disabledAt' | 'deletedAt';
  limits?: TurnLimits; acp?: boolean; steps?: readonly unknown[]; slowProgress?: () => Promise<void> | void; envelope?: boolean;
  turnLimits?: () => TurnLimits;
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
  const exits = new Map<string, (error?: Error) => void>();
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
      exits.set(id, input.onExit as never);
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
  const acpLog = join(root, 'acp.jsonl');
  const acp = createAcpAdapter(() => process.execPath, {
    args: [new URL('../../../../packages/session/src/adapters/fixtures/acp.mjs', import.meta.url).pathname, '--delay-ms=60'],
    env: { S4_ACP_FIXTURE_LOG: acpLog }, policy: { stepRefusal: () => undefined } as never,
  });
  const acpStart = acp.start.bind(acp);
  acp.start = async input => { exits.set(input.id!, input.onExit as never); return acpStart(input); };
  const acpPrompts = async () => (await readFile(acpLog, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).filter(e => e.kind === 'recv' && e.message?.method === 'session/prompt')
    .map(e => e.message.params.prompt[0].text as string);
  const station = wiredServices({
    state, workspace: root,
    adapters: { pi: makeAdapter('pi'), claude: makeAdapter('claude'), antigravity: options.acp ? acp : makeAdapter('antigravity') },
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.oldWorkspace && { workspaces: { of: () => undefined, protectedPath: () => false, disabledAt: () => undefined, deletedAt: () => undefined,
      [options.oldWorkspace]: (cwd: string) => cwd.startsWith(cellRoot) ? 'old' : undefined } as never }),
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
    dispatch: () => ({ env: (options.envelope ? { PF_DAEMON_ID: 'm', PF_STEP_TOKEN: 'x'.repeat(20) } : {}) as Record<string, string>, revoke() {} }),
    candidate,
    cancel: async () => {},
    stepServices: productionSteps({ root: cellRoot, guard, hub: { workItemNotes: async () => [] } as never, message: async () => undefined }),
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
    rows: new Map(['demo', 'other'].map(project => [project, { pair: { profile: 'demo', project } }])),
    rowFor: (project: string, wi?: string) => wi === 'wi1' && project === 'demo' ? { view: () => ({ sessionId: butler.id }) } : undefined,
  };
  station.hubs.set('demo', {
    root: cellRoot, hub: 'demo', machine: 'm', guard, tools, memberMailbox: port, projects,
    turnLimits: () => options.turnLimits?.() ?? ({ silenceWindowMs: 600_000, stepTimeoutMs: 0, stallWindowMs: -1 }),
    projectOf: () => 'demo',
    directory: () => ({
      cell: 'demo', mappings: [{ cell: 'demo', workspace: root, projects: ['demo'] }],
      executions: guard.list().map(run => {
        const members = guard.members(run.wi);
        return { cell: 'demo', project: run.lane.project, wi: run.wi, status: run.status,
          ...(run.step && { step: run.step }), round: run.round, ...(run.session && { session: run.session }),
          workspace: root, harness: 'pi',
          ledger: guard.ledger(run.wi).map(({ seq, change }) => ({ seq, change: { kind: change.kind } })),
          members: { agents: members.agents, butler: members.butler,
            woken: Object.fromEntries(Object.entries(members.woken).map(([step, woken]) => [step, { session: woken.session, live: woken.live }])) } };
      }), butlers: [],
    }),
    activityRows: () => [], client: {}, network: () => undefined,
  } as never);
  station.bindExecutionCell('demo', { root: cellRoot, guard });
  const laneDir = join(cellRoot, 'wi1', 'lane');
  await mkdir(laneDir, { recursive: true });
  await writeFile(join(laneDir, 'LANE.md'), '# alpha-lane\n\n## 硬底线\nnone\n');
  await writeFile(join(laneDir, 'alpha.md'), '# Alpha：写实现\n');
  await writeFile(join(laneDir, 'beta.md'), '# Beta：独立检查\n');
  await writeFile(join(laneDir, 'gamma.md'), '# Gamma：补充验证\n');
  await guard.open('wi1', { project: 'demo', slug: 'demo#1', repos: [], header: { lane: 'alpha-lane', steps: [...(options.steps ?? laneSteps)] } as never } as never,
    { step: Object.fromEntries(Object.entries(stepModels).map(([step, model]) => [step, { models: [model] }])) } as never);
  t.after(async () => {
    for (const gate of startGates.values()) gate.resolve();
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
  if (options.slowProgress) guard.onProgress(options.slowProgress as never);
  return { acpPrompts, exits, laneDir, stepModels, root, state, cellRoot, station, guard, tools, butler, port, prompts, starts, delivers, closed, held, emitters, startGates, fixed, sendButler, sendStep, butlerBox };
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

test("the ticket's page learns when a step is woken and when it stops", async t => {
  const w = await world(t, { hold: turn => turn.step === 'beta' });
  let changes = 0;
  w.station.bus.subscribe([topics.run('demo', 'wi1')], null, event => { if (!('reset' in event) && event.kind === 'member.changed') changes++; });
  const pages = signedIn(executionPages(w.station, { lanes: {} as never, custom: '' }));
  const read = async () => {
    let body = '';
    const url = new URL('https://host.test/api/polyforge/runs/wi1?hub=demo&project=demo');
    const res = { writeHead() { return res; }, setHeader() {}, end(text: unknown) { body = String(text); } };
    await pages({ method: 'GET', url: url.pathname + url.search, headers: {} } as never, res as never, url, { token: 't', verify() {}, origin: url });
    return JSON.parse(body) as { ledger: unknown[]; members: { woken: Record<string, { session: string; live: boolean; model?: string }> } };
  };
  const rows = (await read()).ledger.length;
  await w.sendButler('beta', 'review this unit');
  await until(() => w.held.length === 1, 'beta at work');
  assert.equal(changes, 1);
  const { live, session, model } = (await read()).members.woken.beta!;
  assert.deepEqual([live, session, model], [true, w.held[0]!.id, stepModels.beta]);
  for (const turn of w.held) turn.release();
  await until(() => changes === 2, 'beta stopped');
  const after = await read();
  assert.deepEqual([after.members.woken.beta!.live, after.members.woken.beta!.session], [false, session]);
  assert.equal(after.ledger.length, rows);
});

for (const oldWorkspace of ['disabledAt', 'deletedAt'] as const) test(`a letter reaches a working step whose directory lies in an old workspace: ${oldWorkspace}`, async t => {
  const w = await world(t, { oldWorkspace });
  const sent = await w.sendButler('beta', 'still there?');
  await until(async () => ['delivered', 'failed'].includes((await w.butlerBox().status(sent.id)).state), 'letter settled');
  assert.deepEqual([(await w.butlerBox().status(sent.id)).state, (await w.butlerBox().status(sent.id)).reason], ['delivered', undefined]);
});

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
  w.held.find(turn => turn.step === 'alpha')!.release();
  await tick(30);
  assert.equal(w.guard.ledger('wi1').filter(e => e.change.kind === 'step.ended' && e.change.session === w.guard.get('wi1').session).length, 0);
  const alphaSession = w.guard.get('wi1').session!;
  assert.equal(w.station.sessions.hosts.has(alphaSession), true);
  for (const turn of w.held.filter(turn => turn.step === 'beta')) turn.release();
  await until(() => w.guard.ledger('wi1').filter(e => e.change.kind === 'step.ended' && e.change.session === alphaSession).length === 1, 'alpha ended once');
  await tick(40);
  assert.equal(w.guard.ledger('wi1').filter(e => e.change.kind === 'step.ended' && e.change.session === alphaSession).length, 1);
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
  const hubTools = (w.station.hubs.get('demo') as any).tools;
  const originalWake = hubTools.wake.bind(hubTools);
  let wakeCalls = 0;
  hubTools.wake = (input: unknown) => { wakeCalls++; return originalWake(input); };
  const sent = await w.sendButler('beta', 'during tool');
  await tick(40);
  assert.equal(wakeCalls, 0);
  assert.equal(w.starts.filter(s => s.step === 'beta').length, 1);
  assert.equal((await w.butlerBox().status(sent.id)).state, 'pending');
  await w.guard.apply('wi1', { kind: 'tool.done', tool: 'sync' });
  await until(async () => (await w.butlerBox().status(sent.id)).state === 'delivered', 'delivered after tool');
  assert.equal(w.starts.filter(s => s.step === 'beta').length, 2);
  assert.equal(wakeCalls, 1);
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

test('a deferred delivery to a woken step keeps the not-yet-turn line once', async t => {
  let refuse = true;
  const w = await world(t, {
    hold: turn => turn.step === 'beta',
    deliverRefuse: ({ step, text }) => refuse && step === 'beta' && text.includes('delayed preface'),
  });
  const sent = await w.sendButler('beta', 'delayed preface');
  assert.equal(sent.state, 'pending');
  await until(() => w.held.some(turn => turn.step === 'beta'), 'woken beta running');
  await w.sendButler('beta', 'second queued');
  await w.held[0]!.release();
  await until(() => w.delivers.some(row => row.text.includes('delayed preface')) || w.prompts.some(p => p.text.includes('delayed preface')), 'first delivery retried');
  refuse = false;
  for (const held of w.held) held.release();
  await until(async () => (await w.butlerBox().status(sent.id)).state === 'delivered', 'delivered after not-yet-turn retry');
  const texts = [...w.prompts.map(p => p.text), ...w.delivers.map(d => d.text)].filter(text => text.includes('delayed preface'));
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
  await tick(80);
  assert.equal(w.starts.filter(s => s.step === 'beta').length, 0);

  const station2 = wiredServices({ state: w.state, workspace: w.root, adapters: { pi: makeSimple(), claude: makeSimple() } });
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
  const w = await world(t, { hold: turn => turn.step === 'beta', steps: laneSteps.map(step => step.id === 'beta' ? { ...step, budget: '80ms' } : step) });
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
  assert.equal(events.some(event => event.kind === 'step.overtime'), false);
  assert.equal((events.find(event => event.kind === 'member.failed')!.data as { step?: string }).step, 'beta');
  assert.equal(w.guard.members('wi1').woken.beta?.live, false);
  await until(() => !w.station.sessions.hosts.has(session), 'timed out woken session closed');
});

const ended = (w: any, wi = 'wi1') => w.guard.ledger(wi).filter((e: any) => e.change.kind === 'step.ended').map((e: any) => e.change);
const go = (w: any, step: string, extra = {}) => w.tools.call(owner, '/agent/start', { role: 'step', wi: 'wi1', step, ...extra }) as Promise<any>;
const live = (w: any, step: string) => w.guard.members('wi1').woken[step]?.live;

test('a real ACP woken step receives letters at the boundary and after it exits', async t => {
  const w = await world(t, { acp: true });
  const first = await w.sendButler('gamma', 'first acp letter');
  await until(async () => (await w.butlerBox().status(first.id)).state === 'delivered', 'first ACP letter delivered');
  await until(async () => (await w.acpPrompts()).some(text => text.includes('first acp letter')), 'first ACP letter prompted');
  const prompts = await w.acpPrompts();
  assert.ok(prompts.length >= 2);
  assert.ok(prompts[0]!.startsWith('还没正式轮到你，是 butler 的消息叫醒了你。'));
  assert.ok(prompts.some(text => text.includes('first acp letter')));
  const letterPrompt = prompts.find(text => text.includes('first acp letter'))!;
  assert.ok(letterPrompt.startsWith('还没轮到你\n'));
  await until(() => live(w, 'gamma') === false, 'first ACP wake closed');
  const second = await w.sendButler('gamma', 'second acp letter');
  await until(async () => (await w.butlerBox().status(second.id)).state === 'delivered', 'resumed ACP letter delivered');
  await until(async () => (await w.acpPrompts()).some(text => text.includes('second acp letter')), 'second ACP letter prompted');
});

test('an idle current ACP step opens a new reply for a member letter', async t => {
  const w = await world(t, { acp: true, hold: turn => turn.step === 'beta' });
  await w.sendButler('beta', 'hold beta');
  await until(() => w.held.some(turn => turn.step === 'beta'), 'beta held');
  const gamma = await go(w, 'gamma');
  await until(() => w.station.sessions.hosts.has(gamma.session) &&
    w.station.sessions.hosts.get(gamma.session)?.status().running === false, 'gamma idle');
  const sent = await w.sendStep('beta', 'gamma', 'answer for gamma');
  await until(async () => (await w.station.mailbox.local({ kind: 'step', address: `session:${w.fixed('beta')}` }).status(sent.id)).state === 'delivered',
    'idle ACP current receives mail');
  await until(async () => (await w.acpPrompts()).some(text => text.includes('answer for gamma')), 'answer for gamma prompted');
  w.held[0]!.release();
});

test('a promotion notice deferred while a woken step replies keeps the step until it is delivered', async t => {
  let refuse = true;
  const w = await world(t, { hold: turn => turn.step === 'beta', deliverRefuse: ({ text }) => refuse && /正式轮次/.test(text) });
  await w.sendButler('beta', 'wake');
  await until(() => w.held.some(turn => turn.step === 'beta'), 'beta held');
  const promoted = await go(w, 'beta', { context: 'NOTE' });
  refuse = false;
  w.held.find(turn => turn.step === 'beta')!.release();
  await until(() => w.prompts.some(p => /正式轮次 1/.test(p.text)) || w.delivers.some(d => /正式轮次 1/.test(d.text)), 'notice delivered');
  assert.equal(ended(w).length, 0);
  assert.equal(w.station.sessions.hosts.has(promoted.session), true);
});

test('promoting a replying ACP step keeps it alive long enough to receive the promotion notice', async t => {
  const w = await world(t, { acp: true });
  await w.sendButler('gamma', 'review');
  await until(async () => (await w.acpPrompts()).length > 0 && live(w, 'gamma') === true, 'gamma replying');
  const promoted = await go(w, 'gamma', { context: 'NOTE' });
  await until(async () => (await w.acpPrompts()).some(text => /正式轮次 1/.test(text) && /NOTE/.test(text)), 'ACP promotion notice');
  assert.equal(w.guard.view(promoted.session)?.round, 1);
});

test('an ACP step dispatched while its round zero still runs gets the notice after that round, and its dispatch does not fail', async t => {
  const w = await world(t, { acp: true });
  const deliver = t.mock.method(w.station.sessions, 'deliver');
  await w.sendButler('gamma', 'review');
  const running = () => w.station.sessions.hosts.get(w.guard.members('wi1').woken.gamma?.session ?? '')?.status().running === true;
  await until(async () => running() && (await w.acpPrompts()).length > 0, 'gamma in its round zero');
  const promoted = await go(w, 'gamma', { context: 'NOTE' });
  await assert.rejects(deliver.mock.calls.find(call => call.arguments[1].text.includes('正式轮次 1'))!.result!,
    error => reasonCode(error) === 'steer-unsupported');
  await until(async () => (await w.acpPrompts()).some(text => /正式轮次 1/.test(text) && /NOTE/.test(text)), 'the notice after round zero');
  assert.deepEqual([(await w.acpPrompts()).filter(text => /正式轮次 1/.test(text)).length, w.guard.view(promoted.session)?.round, ended(w)], [1, 1, []]);
});

test('a woken process that exits before replying cannot spin the station', async t => {
  const w = await world(t);
  const first = await w.sendButler('gamma', 'one');
  await until(async () => (await w.butlerBox().status(first.id)).state === 'delivered', 'first delivered');
  await until(() => live(w, 'gamma') === false, 'gamma down');
  const resumed = await w.tools.wake({ wi: 'wi1', step: 'gamma', from: 'butler' });
  assert.equal(resumed.state, 'started');
  const session = resumed.session!;
  await until(() => live(w, 'gamma') === true && !w.station.sessions.hosts.get(session)?.status().running, 'gamma resumed idle');
  w.exits.get(session)!(new Error('killed'));
  await tick(100);
  assert.equal(live(w, 'gamma'), true);
  assert.equal(w.station.sessions.hosts.has(session), false);
  const hubTools = (w.station.hubs.get('demo') as any).tools;
  const original = hubTools.wake.bind(hubTools);
  let wakes = 0;
  hubTools.wake = (input: unknown) => {
    wakes++;
    if (wakes > 10) return new Promise(() => {});
    return original(input);
  };
  await w.sendButler('gamma', 'three');
  await until(() => live(w, 'gamma') === false, 'gamma down again');
  await tick(500);
  assert.ok(wakes <= 10, `wake spun ${wakes} times`);
  assert.equal(live(w, 'gamma'), false);
  assert.equal(w.station.sessions.hosts.has(session), false);
});

test('a ticket parked before connect resumes and wakes its queued member mail', async t => {
  const w = await world(t);
  await w.tools.pause('wi1');
  const sent = await w.sendButler('beta', 'while parked');
  assert.equal(sent.state, 'pending');
  const simple = (): Adapter => ({
    available: async () => true,
    async start(input) {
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
  });
  const st2 = stationServices({ state: w.state, workspace: w.root, adapters: { pi: simple(), claude: simple() } });
  let tools2: ReturnType<typeof runTools>;
  const guard2 = new Guard({
    root: w.cellRoot, hub: 'demo', bus: st2.bus, slots: st2.slots, stepTimeoutMs: 60_000,
    stop: async (_, id, cause) => { await tools2.close(id, cause); }, pendingwrites: { async enqueue() {} },
    sessionMessages: id => st2.sessions.store.history(id, Infinity).messages,
  });
  tools2 = runTools({
    root: w.cellRoot, hub: 'demo', guard: guard2, sessions: st2.sessions, mailbox: st2.mailbox,
    dispatch: () => ({ env: {}, revoke() {} }), candidate: name => candidatePicks(name ?? '')!,
  });
  const port = memberMailboxPort({
    runs: () => guard2.list(), members: wi => guard2.members(wi),
    startedStep: (wi, id) => {
      const change = guard2.ledger(wi).findLast(({ change }) => change.kind === 'step.started' && change.session === id)?.change;
      return change?.kind === 'step.started' ? change.step : undefined;
    },
    butlerSession: () => w.butler.id, logicalButler: project => `butler:demo/${project}` as const,
  });
  await guard2.recover();
  await st2.mailbox.recover();
  const connection = {
    root: w.cellRoot, hub: 'demo', machine: 'm', guard: guard2, tools: tools2, memberMailbox: port,
    projects: { rows: new Map(), rowFor: (project: string, wi?: string) => project === 'demo' && wi === 'wi1'
      ? { view: () => ({ sessionId: w.butler.id }) } : undefined },
    turnLimits: () => ({ silenceWindowMs: 600_000, stepTimeoutMs: 0, stallWindowMs: -1 }),
    projectOf: () => 'demo', directory: () => ({ cell: 'demo', mappings: [], executions: [], butlers: [] }),
    activityRows: () => [], client: {}, network: () => undefined,
  };
  guard2.onChange(event => { if (!('removed' in event)) st2.recheckTicket('demo', event.wi); });
  st2.hubs.set('demo', connection as never);
  await tools2.resume('wi1');
  await until(async () => (await st2.mailbox.local({ kind: 'butler', address: `session:${w.butler.id}` }).status(sent.id)).state === 'delivered',
    'queued mail after resume');
  await guard2.close();
});

test('ACP mail waiting at the boundary when the step hands off wakes it afterwards', async t => {
  const w = await world(t, { acp: true });
  const current = await go(w, 'gamma');
  const sent = await w.sendButler('gamma', 'MAILQ');
  assert.equal(sent.state, 'pending');
  await w.tools.call({ kind: 'step', wi: 'wi1', session: current.session }, '/step/handoff', { status: 'done', body: 'done' });
  await until(async () => (await w.butlerBox().status(sent.id)).state === 'delivered', 'mail delivered after handoff');
  await until(() => live(w, 'gamma') === false, 'woken gamma closed');
});

test('pending mail to another ticket does not keep the current step alive', async t => {
  const w = await world(t, { hold: turn => turn.step === 'alpha' });
  await w.guard.open('wi2', w.guard.get('wi1').lane as never, w.guard.get('wi1').settings as never);
  await go(w, 'alpha');
  await until(() => w.held.some(turn => turn.step === 'alpha'), 'alpha held');
  const box = w.station.mailbox.local({ kind: 'step', address: `session:${w.fixed('alpha')}` });
  const sent = await box.send({ to: `agent:${w.guard.members('wi2').agents.beta}@localhost`, text: 'cross ticket',
    scope: { hub: 'demo', project: 'demo' }, workItem: 'wi1' });
  w.held[0]!.release();
  await until(() => ended(w).length === 1, 'alpha ends once');
  assert.equal(sent.state, 'pending');
});

test('a failed mail delivery rechecks the waiting current step', async t => {
  const w = await world(t, { hold: turn => turn.step === 'alpha' });
  await go(w, 'alpha');
  await until(() => w.held.some(turn => turn.step === 'alpha'), 'alpha held');
  const hub = w.station.hubs.get('demo') as any;
  const original = hub.projects.rowFor;
  hub.projects.rowFor = () => undefined;
  const box = w.station.mailbox.local({ kind: 'step', address: `session:${w.fixed('alpha')}` });
  const sent = await box.send({ to: `agent:${w.guard.members('wi1').butler}@localhost`, text: 'to butler',
    scope: { hub: 'demo', project: 'demo' }, workItem: 'wi1' });
  w.held[0]!.release();
  await tick(100);
  assert.equal(ended(w).length, 0);
  hub.projects.rowFor = () => ({ view: () => ({ sessionId: 'other' }) });
  await w.station.mailbox.recover();
  await until(() => ended(w).length === 1, 'alpha rechecked after failure');
  assert.equal((await box.status(sent.id)).state, 'failed');
  hub.projects.rowFor = original;
});

test('mail deferred before promotion is delivered without the not-yet-turn line', async t => {
  let refuse = true;
  const w = await world(t, { hold: turn => turn.step === 'beta', deliverRefuse: ({ text }) => refuse && /LATE/.test(text) });
  await w.sendButler('beta', 'one');
  await until(() => w.held.length > 0, 'beta held');
  w.held[0]!.release();
  await until(() => live(w, 'beta') === false, 'beta closed');
  await w.sendButler('beta', 'two');
  await until(() => w.held.length > 1, 'beta resumed');
  const sent = await w.sendButler('beta', 'LATE');
  await w.tools.wake({ wi: 'wi1', step: 'beta', from: 'butler' });
  await go(w, 'beta');
  refuse = false;
  await w.station.mailbox.flush(`session:${w.fixed('beta')}` as never);
  await until(async () => (await w.butlerBox().status(sent.id)).state === 'delivered', 'LATE delivered');
  const text = [...w.delivers, ...w.prompts].filter(d => /LATE/.test(d.text)).at(-1)!.text;
  assert.ok(!text.startsWith('还没轮到你'), text.slice(0, 80));
});

test('mail during the real crash cleanup window stays pending', async t => {
  const w = await world(t, { envelope: true, hold: turn => turn.step === 'alpha' && /alpha@1/.test(turn.text) });
  const started = await go(w, 'alpha');
  const cleanup = w.tools.ended(started.session, 'exit_other');
  await until(() => !w.station.sessions.hosts.has(started.session), 'host gone');
  const sent = await w.sendButler('alpha', 'MAILZ');
  await tick(800);
  assert.notEqual((await w.butlerBox().status(sent.id)).state, 'failed');
  await cleanup;
});

test('a failed wake keeps an outsider owner letter queued', async t => {
  const w = await world(t, { startError: step => step === 'beta' ? 'no model' : undefined });
  const user = w.station.mailbox.local({ kind: 'user' });
  const ownerLetter = await user.send({ to: `agent:${w.fixed('beta')}@localhost`, text: 'owner queued', scope: { hub: 'demo', project: 'demo' } });
  const failed = await w.sendButler('beta', 'wake fails');
  await until(async () => (await w.butlerBox().status(failed.id)).state === 'failed', 'member letter failed');
  assert.equal((await user.status(ownerLetter.id)).state, 'pending');
});

test('a woken step reply waits while it still has own pending mail', async t => {
  const w = await world(t, { hold: turn => turn.step === 'beta' });
  await w.sendButler('beta', 'first wake');
  await until(() => w.held.some(turn => turn.step === 'beta'), 'beta held');
  const session = w.guard.members('wi1').woken.beta!.session;
  await w.station.mailbox.hold(session);
  const second = await w.sendButler('beta', 'second pending');
  w.held[0]!.release();
  await tick(100);
  assert.equal(live(w, 'beta'), true);
  assert.equal(w.station.sessions.hosts.has(session), true);
  assert.equal((await w.butlerBox().status(second.id)).state, 'pending');
});

test('a current step reply waits for pending member mail even with no other replying step', async t => {
  const w = await world(t, { hold: turn => turn.step === 'alpha' });
  const started = await go(w, 'alpha');
  await until(() => w.held.some(turn => turn.step === 'alpha'), 'alpha held');
  await w.station.mailbox.hold(started.session);
  const sender = w.station.mailbox.local({ kind: 'step', address: `session:${w.fixed('beta')}` });
  const sent = await sender.send({ to: `agent:${w.fixed('alpha')}@localhost`, text: 'pending for current',
    workItem: 'wi1', scope: { hub: 'demo', project: 'demo' } });
  w.held[0]!.release();
  await tick(100);
  assert.equal(ended(w).length, 0);
  assert.equal(w.station.sessions.hosts.has(started.session), true);
  assert.equal((await sender.status(sent.id)).state, 'pending');
});

test('a current step reply waits while another member is being woken', async t => {
  const w = await world(t, { holdStart: env => env?.PF_STEP === 'beta', hold: turn => turn.step === 'alpha' });
  const started = await go(w, 'alpha');
  await until(() => w.held.some(turn => turn.step === 'alpha'), 'alpha held');
  const sent = await w.sendButler('beta', 'wake beta');
  await until(() => w.startGates.size === 1, 'beta wake starting');
  await w.station.mailbox.failPending(`session:${w.fixed('beta')}` as never, 'test', () => true);
  w.held.find(turn => turn.step === 'alpha')!.release();
  await tick(100);
  assert.equal(ended(w).length, 0);
  assert.equal(w.station.sessions.hosts.has(started.session), true);
  for (const gate of w.startGates.values()) gate.resolve();
  await tick(100);
  assert.ok(sent.id);
});

test('a butler reply ending rechecks the waiting current step', async t => {
  const w = await world(t, { hold: turn => turn.step === 'alpha' || turn.text.includes('butler work') });
  void w.station.sessions.turn(owner, { id: w.butler.id, text: 'butler work' }).catch(() => {});
  await until(() => w.held.length === 1, 'butler busy');
  await go(w, 'alpha');
  await until(() => w.held.length === 2, 'alpha held');
  w.held.find(turn => turn.text.includes('butler work'))!.release();
  await tick(100);
  void w.station.sessions.turn(owner, { id: w.butler.id, text: 'butler work' }).catch(() => {});
  await until(() => w.held.length === 3, 'butler busy again');
  const session = w.guard.get('wi1').session!;
  w.held.find(turn => turn.step === 'alpha')!.release();
  await tick(100);
  assert.equal(ended(w).length, 0);
  assert.equal(w.station.sessions.hosts.has(session), true);
  w.held.find(turn => turn.text.includes('butler work'))!.release();
  await until(() => ended(w).length === 1, 'alpha ends after butler reply');
});

test('a stalled woken member is closed and reported as member.failed', async t => {
  const w = await world(t, {
    hold: turn => turn.step === 'beta',
    turnLimits: () => ({ silenceWindowMs: 600_000, stepTimeoutMs: 0, stallWindowMs: 60 }),
  });
  const failed: unknown[] = [];
  const stalled: unknown[] = [];
  w.station.bus.subscribe([topics.run('demo', 'wi1')], null, event => {
    if ('reset' in event) return;
    if (event.kind === 'member.failed') failed.push(event.data);
    if (event.kind === 'step.stalled') stalled.push(event.data);
  });
  await w.sendButler('beta', 'stall');
  await until(() => failed.length === 1, 'stalled woken member reported');
  assert.equal((failed[0] as { step?: string }).step, 'beta');
  assert.equal((stalled.at(-1) as { step?: string } | undefined)?.step, 'beta');
  assert.equal(live(w, 'beta'), false);
});

test('a wake that resumes an idle session with no letter left in its mailbox closes it', async t => {
  const w = await world(t);
  const first = await w.sendButler('beta', 'first');
  await until(async () => (await w.butlerBox().status(first.id)).state === 'delivered', 'first delivered');
  await until(() => live(w, 'beta') === false, 'beta closed');
  const originalResume = w.station.sessions.resume.bind(w.station.sessions);
  const gate = Promise.withResolvers<void>();
  let held = false;
  w.station.sessions.resume = async (principal, input, signal) => {
    if (!held && input.id === w.guard.members('wi1').woken.beta?.session) { held = true; await gate.promise; }
    return originalResume(principal, input, signal);
  };
  const second = await w.sendButler('beta', 'second');
  await until(() => held, 'resume held');
  await w.station.mailbox.failPending(`session:${w.fixed('beta')}` as never, 'gone', () => true);
  gate.resolve();
  await tick(250);
  assert.equal(live(w, 'beta'), false);
  assert.equal((await w.butlerBox().status(second.id)).state, 'failed');
});

test('step identity, local self, cell send and bound mailbox use the fixed member address', async t => {
  const w = await world(t, { hold: turn => turn.step === 'alpha' });
  const started = await go(w, 'alpha');
  await until(() => w.held.some(turn => turn.step === 'alpha'), 'alpha running');
  const fixed = w.fixed('alpha');
  assert.notEqual(fixed, started.session);
  const claims = { kind: 'step', cell: 'demo', project: 'demo', wi: 'wi1', step: 'alpha', round: 0, session: started.session, spawnN: 1 };
  const ctx = stationLocalContext(w.station, { kind: 'step', claims } as never, {});
  const self = await localAction(w.station, ctx, 'self') as { address: string };
  assert.equal(self.address, `agent:${fixed}@localhost`);
  const sent = await localAction(w.station, ctx, 'send', { body: { to: `agent:${w.fixed('beta')}@localhost`, text: 'from fixed local' } }) as { from: string };
  assert.equal(sent.from, `session:${fixed}`);
  const bound = w.station.mailbox.for({ kind: 'step', session: started.session }, { hub: 'demo', project: 'demo' });
  const boundSent = await bound.send(`session:${fixed}`, 'butler:demo/demo', { text: 'bound fixed sender' });
  assert.equal((await w.station.mailbox.message({ hub: 'demo', project: 'demo' }, boundSent.id))?.from, `session:${fixed}`);
  const route = executionRoutes.find(row => row.method === 'POST' && row.path === socket.msgSend.path)!;
  const handle = route.handler({ services: w.station, connection: () => w.station.hub('demo') } as never);
  const write = async (letter: object) => {
    const res = await handle({ params: {}, rawQuery: '', identity: { kind: 'step', claims }, headers: {},
      body: Buffer.from(JSON.stringify({ to: 'butler', from: `session:${fixed}`, ...letter })),
      hub: { profile: 'demo' }, signal: new AbortController().signal } as never);
    return JSON.parse(Buffer.from(res.body).toString());
  };
  const doc = await write({ text: 'route fixed sender' });
  assert.ok(doc.id);
  assert.equal(doc.to, `session:${w.butler.id}`);
  assert.equal((await write({ text: 'about another ticket', ref: { wi: 'wi_other' } })).to, doc.to, 'a step has one butler, whatever ticket it writes about');
  const letter = await w.station.mailbox.message({ hub: 'demo', project: 'demo' }, doc.id);
  assert.deepEqual([letter?.from, letter?.to], [`session:${fixed}`, doc.to]);
  await until(async () => (await w.station.mailbox.message({ hub: 'demo', project: 'demo' }, doc.id))?.status === 'delivered', 'route mail delivered');
});

test('a letter to butler sent through the station follows the ticket it names, and an ended ticket has no butler to write to', async t => {
  const w = await world(t);
  const { station, butler } = w;
  const session = await station.sessions.start(owner, { cwd: w.root, harness: 'pi' });
  const human = 'user:owner@localhost';
  const handle = executionRoutes.find(row => row.method === 'POST' && row.path === socket.msgSend.path)!
    .handler({ services: station, connection: () => station.hub('demo') } as never);
  const send = async (identity: object, headers: Record<string, string>, wi?: string, more = {}) => {
    const res = await handle({ params: {}, rawQuery: '', identity, headers, hub: { profile: 'demo' }, signal: new AbortController().signal,
      body: Buffer.from(JSON.stringify({ to: 'butler', text: 'q', project: 'demo', ...(wi && { ref: { wi } }), ...more })) } as never);
    const { id, to } = JSON.parse(Buffer.from(res.body).toString());
    const message = (await station.mailbox.message({ hub: 'demo', project: 'demo' }, id))!;
    assert.equal(to, message.to, 'the answer names who really got it');
    return message;
  };
  const person = { kind: 'user', profile: 'demo' }, marker = { 'x-pf-station-session': session.id };
  const own = { kind: 'butler', claims: { kind: 'butler', cell: 'demo', project: 'demo', wi: 'wi1', step: '', round: 0, session: butler.id, spawnN: 1 } };
  assert.equal((await send(person, {}, 'demo#1')).to, `session:${butler.id}`, 'a slug names the ticket too');
  assert.equal((await send(person, marker, 'wi1')).to, `session:${butler.id}`);
  assert.equal((await send(person, marker)).to, human);
  const report = await send(own, {});
  assert.deepEqual([report.from, report.to, report.workItem], [`session:${butler.id}`, human, 'wi1']);
  assert.equal((await send(own, {}, undefined, { to: 'butler:demo/demo' })).from, report.from, 'the full address is the same address');
  for (const project of ['', 'other']) {
    assert.equal((await send(person, {}, 'wi1', { project })).to, `session:${butler.id}`, `the ticket tells the project, not ${project || 'nothing'}`);
  }
  const inbox = () => station.mailbox.local({ kind: 'user' }).inbox({ unread: true });
  const pages = executionPages(station, { lanes: {} as never, custom: '' });
  assert.ok((await inbox()).some(message => message.id === report.id));
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ id: report.id }))]), { method: 'POST', url: '/api/inbox/ack',
    headers: { origin: 'https://host.test', 'content-type': 'application/json' } });
  const res = { status: 0, writeHead(status: number) { res.status = status; return res; }, setHeader() {}, end() {} };
  await signedIn(pages)(req as never, res as never, new URL('https://host.test/api/inbox/ack'), { token: 't', verify() {}, origin: new URL('https://host.test') });
  assert.deepEqual([res.status, (await inbox()).some(message => message.id === report.id)], [200, false], 'the page marks a letter read');
  await assert.rejects(send(person, {}, 'wi_ended'), { detail: '这张票没在跑，请用「开聊」' });

  const to = `agent:${w.guard.members('wi1').butler}@localhost`;
  await w.guard.apply('wi1', { kind: 'decision', action: 'fail', why: 'over' }, w.guard.get('wi1'));
  for (const ctx of [stationLocalContext(station, person as never, {}), stationLocalContext(station, person as never, marker)]) {
    await assert.rejects(localAction(station, ctx, 'send', { body: { to, text: 'too late' } }), { code: 'CORE-409', detail: '票已结束' });
  }
  await assert.rejects(station.mailbox.local({ kind: 'user' }).reply(report.id, { text: 'thanks' }), { code: 'CORE-409', detail: '票已结束' });
  assert.equal((await send(person, marker, 'wi1')).to, human);
});

test('a finished wake rechecks a waiting current step even when the wake leaves no letter or reply', async t => {
  const w = await world(t, { hold: turn => turn.step === 'alpha' });
  const first = await w.sendButler('beta', 'first');
  await until(async () => (await w.butlerBox().status(first.id)).state === 'delivered', 'first delivered');
  await until(() => live(w, 'beta') === false, 'beta closed');
  const alpha = await go(w, 'alpha');
  await until(() => w.held.some(turn => turn.step === 'alpha'), 'alpha held');
  const originalResume = w.station.sessions.resume.bind(w.station.sessions);
  const gate = Promise.withResolvers<void>();
  let resumeHeld = false;
  w.station.sessions.resume = async (principal, input, signal) => {
    if (!resumeHeld && input.id === w.guard.members('wi1').woken.beta?.session) { resumeHeld = true; await gate.promise; }
    return originalResume(principal, input, signal);
  };
  const second = await w.sendButler('beta', 'second');
  await until(() => resumeHeld, 'beta wake resume held');
  w.held.find(turn => turn.step === 'alpha')!.release();
  await tick(100);
  assert.equal(ended(w).length, 0);
  await w.station.mailbox.failPending(`session:${w.fixed('beta')}` as never, 'gone', () => true);
  gate.resolve();
  await until(() => ended(w, 'wi1').some((change: { session?: string }) => change.session === alpha.session), 'alpha reconsidered after wake finished');
  assert.equal(live(w, 'beta'), false);
  assert.equal((await w.butlerBox().status(second.id)).state, 'failed');
});

test('taking mail at an ACP boundary rechecks the step after pickup', async t => {
  const w = await world(t, { acp: true });
  const current = await go(w, 'gamma');
  const expire = w.station.mailbox.expireDispatch.bind(w.station.mailbox);
  let expired = 0;
  w.station.mailbox.expireDispatch = async (...args: Parameters<typeof expire>) => { expired++; return expire(...args); };
  const take = w.station.mailbox.takeForDispatch.bind(w.station.mailbox);
  let changed = false;
  w.station.mailbox.takeForDispatch = async (id, dispatch) => {
    const picked = await take(id, dispatch);
    if (picked && !changed) {
      changed = true;
      await w.guard.apply('wi1', { kind: 'step.ended', session: current.session, cause: 'stopped' });
    }
    return picked;
  };
  const sent = await w.sendButler('gamma', 'boundary stale');
  await until(() => changed && expired > 0, 'expired after pickup state changed');
  await tick(200);
  assert.equal((await w.acpPrompts()).some(text => text.includes('boundary stale')), false);
  assert.equal(sent.state, 'pending');
  w.station.mailbox.expireDispatch = expire;
  w.station.mailbox.takeForDispatch = take;
});

for (const [reason, outcome] of [
  ['claude-steer-not-ready', 'told'], ['claude-self-started', 'told'], ['pi-compacting', 'told'],
  ['turn-busy', 'told'], ['turn-starting', 'told'], ['lifecycle', 'told'],
  ['turn-stopping', 'later'], ['turn-ended', 'later'], ['session-busy', 'later'],
  ['session-stopped', 'stopped'], ['not-running', 'failed'], ['steer-unsupported', 'failed'], [undefined, 'failed'],
] as const) {
  test(`a running step that refuses a letter with ${reason ?? 'no reason'}: ${outcome}, whatever the words say`, async t => {
    const w = await world(t, { hold: turn => turn.step === 'alpha' });
    const { session } = await go(w, 'alpha');
    await until(() => w.held.length === 1, 'alpha running');
    const { sessions, mailbox } = w.station;
    const send = (text: string) => async () => (await w.sendButler('alpha', text)).id;
    const answer = (text: string) => async () => (await mailbox.answer({ hub: 'demo', project: 'demo' }, w.guard.get('wi1'), text)).id;
    const waits = outcome === 'told' || outcome === 'later';
    for (const [text, write, method, refusal, state, told] of [
      ['ordinary, thrown', send, 'admit', 'throw', waits || outcome === 'stopped' ? 'pending' : 'failed', outcome === 'told'],
      ['ordinary, answered', send, 'admit', 'answer', waits || outcome === 'stopped' ? 'pending' : 'failed', waits || outcome === 'stopped'],
      ['formal, thrown', answer, 'deliver', 'throw', waits ? 'pending' : 'failed', outcome === 'told'],
    ] as const) {
      const refused = failure(409, 'session-busy: Session is not running.', { accepted: false, ...(reason && { reason }) });
      const refuse = t.mock.method(sessions, method, (async () => {
        if (refusal === 'throw') throw refused;
        return { outcome: 'refused', reason: reason ?? 'refused', detail: refused.detail };
      }) as never);
      const subscribed = t.mock.method(sessions, 'onAvailable', () => () => {});
      const id = await write(text)();
      const box = `session:${w.fixed('alpha')}` as const;
      const status = () => mailbox.pending([box]).some(row => row.message.id === id) ? 'pending' : 'settled';
      assert.deepEqual([status(), subscribed.mock.callCount() === 1], [state === 'pending' ? 'pending' : 'settled', told], text);
      refuse.mock.restore();
      subscribed.mock.restore();
      for (let i = 0; i < 2; i++) await mailbox.flush(box);
      assert.equal(w.delivers.filter(row => row.id === session && row.text.includes(text)).length, state === 'pending' ? 1 : 0, `${text}: sent once or never`);
      if (refusal !== 'throw' || write === answer) continue;
      assert.equal((await w.butlerBox().inbox()).filter(row => row.id === `failure:${id}`).length, state === 'failed' ? 1 : 0, 'its writer is told of a letter that was not delivered');
    }
    for (const held of w.held) held.release();
  });
}
