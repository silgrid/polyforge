import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RunsScope } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { connect } from '@polyforge/execution';
import { TokenRegistry } from '@polyforge/identity';
import { localAction } from '@polyforge/messaging/host';
import { TaskSlots, type Adapter } from '@polyforge/session/host';
import { formatLane } from '@polyforge/workflow/host';
import { assembleRuns } from '../../src/engine/runs.ts';
import { stationLocalContext } from '../../src/local.ts';
import { owner, stationServices } from '../../src/services.ts';
import { engine } from './hub-engine.ts';

type Controllable = {
  id: string;
  step?: string;
  harness: 'pi' | 'antigravity';
  prompts: string[];
  delivers: string[];
  closed: boolean;
  emit(event: Record<string, unknown>): void;
  record(line: string): void;
  settle(): void;
};

const builtins = fileURLToPath(new URL('../../../../workflows', import.meta.url));
const tick = (ms = 10) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
    if (await check()) return;
    await tick(10);
  }
  assert.fail(`missing ${what}`);
}

const acpToolStart = (toolCallId: string) => JSON.stringify({
  jsonrpc: '2.0',
  method: 'session/update',
  params: { sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId, title: 'run_command', status: 'in_progress' } },
});

const acpToolDone = (toolCallId: string) => JSON.stringify({
  jsonrpc: '2.0',
  method: 'session/update',
  params: { sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' } },
});

const acpTextChunk = (text: string) => JSON.stringify({
  jsonrpc: '2.0',
  method: 'session/update',
  params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
});

const piTurnWork = () => [
  JSON.stringify({ type: 'turn_start' }),
  JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'working' } }),
];

function makeControllableAdapter(
  controlled: Map<string, Controllable>,
  harness: 'pi' | 'antigravity',
  protocol?: Adapter['protocol'],
): Adapter {
  return {
    ...(protocol && { protocol }),
    available: async () => true,
    catalog: async () => ({ models: [{ provider: 'fixture', id: 'model', name: 'model' }] }),
    async start(input) {
      const id = input.id!;
      const env = input.dispatch?.env ?? input.env;
      const ctrl: Controllable = {
        id,
        step: env?.PF_STEP,
        harness,
        prompts: [],
        delivers: [],
        closed: false,
        emit: event => input.onEvent(event),
        record: line => input.onRecord?.(line),
        settle: () => input.onEvent({ type: 'agent_settled' }),
      };
      controlled.set(id, ctrl);
      return {
        async prompt(text) {
          ctrl.prompts.push(text);
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        },
        async deliver(text) {
          ctrl.delivers.push(text);
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        },
        async abort() {},
        close() {
          ctrl.closed = true;
          setImmediate(() => input.onExit());
        },
      };
    },
  };
}

async function ticketWorld(t: TestContext, opts: {
  silenceWindowMs?: number;
  stepTimeoutMs?: number;
  buildModel?: string;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'step-supervision-'));
  for (const dir of ['data', 'config', 'host', 'remote']) await mkdir(join(root, dir), { recursive: true });
  await writeFile(
    join(root, 'config', 'config.toml'),
    `[hub.default]\nserver = "http://127.0.0.1:9"\n[workspace."${root}"]\nname = "ws"\nproject.demo.hub = "default"\n`,
    { mode: 0o600 },
  );
  const controlled = new Map<string, Controllable>();
  const pi = makeControllableAdapter(controlled, 'pi');
  const antigravity = makeControllableAdapter(controlled, 'antigravity', 'acp');
  const station = stationServices(
    { state: join(root, 'state'), workspace: root, adapters: { pi, claude: pi, antigravity } },
    undefined,
    () => {},
  );
  const c = engine(root, 'claude', ['pi:fixture/model']) as unknown as {
    cfg: { workflowsDir: string; dataDir: string; supervision: { silenceWindowMs: number; toolWindowMs: number } };
    live: { getStepTimeout: () => bigint; getStallWindow: () => bigint };
  };
  c.cfg.workflowsDir = builtins;
  c.cfg.supervision.silenceWindowMs = opts.silenceWindowMs ?? 600_000;
  c.cfg.supervision.toolWindowMs = 600_000;
  c.live.getStepTimeout = () => BigInt(opts.stepTimeoutMs ?? 60_000) * 1_000_000n;
  c.live.getStallWindow = () => 0n;
  const tokens = new TokenRegistry();
  const connection = connect(c as never, station as never, tokens, new TaskSlots(station.slots), {
    env: { HOME: root, PATH: process.env.PATH },
    now: () => new Date(),
  });
  station.hubs.set('default', connection as never);
  station.bindExecutionCell('default', { root: connection.root, guard: connection.guard });
  const laneDir = join(connection.root, 'wi1', 'lane');
  await mkdir(laneDir, { recursive: true });
  await writeFile(join(laneDir, 'LANE.md'), '# supervision-lane\n\n## 硬底线\nnone\n');
  await writeFile(join(laneDir, 'build.md'), '# Build\n');
  await writeFile(join(laneDir, 'review.md'), '# Review\n');
  await connection.guard.open('wi1', {
    project: 'demo',
    slug: 'demo#1',
    repos: [],
    header: {
      lane: 'supervision-lane',
      steps: [
        { id: 'build', run: 'session', brief: 'build.md', access: { network: 'open' } },
        { id: 'review', run: 'session', brief: 'review.md' },
      ],
    } as never,
  } as never, {
    step: {
      build: { models: [opts.buildModel ?? 'pi:fixture/model'] },
      review: { models: ['pi:fixture/model'] },
    },
  } as never);
  const events: { kind: string; data: Record<string, unknown> }[] = [];
  station.bus.subscribe([topics.run('default', 'wi1')], null, event => {
    if (!('reset' in event)) events.push({ kind: event.kind, data: event.data as Record<string, unknown> });
  });
  t.after(async () => {
    await connection.stop().catch(() => {});
    for (const id of [...station.sessions.hosts.keys()]) await station.sessions.stop(owner, { id }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const fixed = (step: string) => connection.guard.members('wi1').agents[step]!;
  const startStep = async (step: string) => {
    const started = await connection.tools.call({ kind: 'user' }, '/agent/start', { wi: 'wi1', role: 'step', step }) as { session: string };
    await until(() => (controlled.get(started.session)?.prompts.length ?? 0) >= 1, `${step} prompt`);
    return controlled.get(started.session)!;
  };
  const stepSend = async (fromStep: string, fromSession: string, toStep: string, text: string) => {
    const claims = { kind: 'step', cell: 'default', project: 'demo', wi: 'wi1', step: fromStep, round: 0, session: fromSession, spawnN: 1 };
    const ctx = stationLocalContext(station, { kind: 'step', claims } as never, {});
    return await localAction(station, ctx, 'send', { body: { to: `agent:${fixed(toStep)}@localhost`, text } }) as { id: string };
  };
  const stepReply = async (fromStep: string, fromSession: string, letterId: string, text: string) => {
    const claims = { kind: 'step', cell: 'default', project: 'demo', wi: 'wi1', step: fromStep, round: 0, session: fromSession, spawnN: 1 };
    const ctx = stationLocalContext(station, { kind: 'step', claims } as never, {});
    return await localAction(station, ctx, 'reply', { body: { id: letterId, text } }) as { id: string };
  };
  const endedEntries = () => connection.guard.ledger('wi1')
    .filter(({ change }) => change.kind === 'step.ended' || change.kind === 'step.overtime')
    .map(({ change }) => change);
  const heard = (ctrl: Controllable, text: string) => ctrl.prompts.some(p => p.includes(text)) || ctrl.delivers.some(d => d.includes(text));
  return { root, station, connection, controlled, events, fixed, startStep, stepSend, stepReply, endedEntries, heard };
}

test('build stays alive when review is between turns with a running background subagent and wakes on reply', async t => {
  const w = await ticketWorld(t);
  const build = await w.startStep('build');
  const sent = await w.stepSend('build', build.id, 'review', 'please review unit A');
  await until(() => Boolean(w.connection.guard.members('wi1').woken.review?.live), 'review woken');
  const reviewSession = w.connection.guard.members('wi1').woken.review!.session;
  const review = w.controlled.get(reviewSession)!;
  await until(() => w.heard(review, 'please review unit A'), 'review received mail');

  const startedAt = Date.now();
  review.emit({ type: 'background_task', taskId: 'sub-1', kind: 'agent', label: 'Review unit A', status: 'running', startedAt });
  review.settle();
  const reviewHost = w.station.sessions.hosts.get(reviewSession)!;
  assert.equal(reviewHost.status().running, false);
  assert.equal(reviewHost.backgroundRunning, true);

  build.settle();
  await tick(150);
  assert.deepEqual(w.endedEntries(), []);
  assert.equal(w.station.sessions.hosts.has(build.id), true);

  review.emit({ type: 'background_task', taskId: 'sub-1', kind: 'agent', label: 'Review unit A', status: 'completed', startedAt });
  await w.stepReply('review', reviewSession, sent.id, 'unit A approved');
  await until(
    () => build.prompts.some(text => text.includes('unit A approved')) || build.delivers.some(text => text.includes('unit A approved')),
    'build woke on review reply',
  );
  assert.deepEqual(w.endedEntries(), []);
});

test('build command ending during review background wake grace does not close review or end build', async t => {
  const w = await ticketWorld(t);
  const build = await w.startStep('build');
  const sent = await w.stepSend('build', build.id, 'review', 'please review unit A grace');
  await until(() => Boolean(w.connection.guard.members('wi1').woken.review?.live), 'review woken');
  const reviewSession = w.connection.guard.members('wi1').woken.review!.session;
  const review = w.controlled.get(reviewSession)!;
  await until(() => w.heard(review, 'please review unit A grace'), 'review received mail');

  const principal = { kind: 'step', wi: 'wi1', session: build.id } as const;
  const started = await w.connection.tools.call(principal, '/step/run', { phase: 'begin', argv: ['true'] }) as { id: string };
  const startedAt = Date.now();
  review.emit({ type: 'background_task', taskId: 'sub-grace', kind: 'agent', label: 'Review unit A', status: 'running', startedAt });
  review.settle();
  build.settle();

  review.emit({ type: 'background_task', taskId: 'sub-grace', kind: 'agent', label: 'Review unit A', status: 'completed', startedAt });
  await tick(40);
  await w.connection.tools.call(principal, '/step/run', { phase: 'end', id: started.id, exit: 0 });
  await tick(150);

  assert.equal(w.connection.guard.members('wi1').woken.review?.live, true);
  assert.equal(w.station.sessions.hosts.has(reviewSession), true);
  assert.deepEqual(w.endedEntries(), []);

  review.emit({ type: 'agent_start' });
  await w.stepReply('review', reviewSession, sent.id, 'unit A grace approved');
  review.settle();
  await until(
    () => build.prompts.some(text => text.includes('unit A grace approved')) || build.delivers.some(text => text.includes('unit A grace approved')),
    'build woke on review reply after command end',
  );
  assert.deepEqual(w.endedEntries(), []);
});

test('build stays alive when review is live without background work and has not replied, and wakes on reply', async t => {
  const w = await ticketWorld(t);
  const build = await w.startStep('build');
  const sent = await w.stepSend('build', build.id, 'review', 'please review unit B');
  await until(() => Boolean(w.connection.guard.members('wi1').woken.review?.live), 'review woken');
  const reviewSession = w.connection.guard.members('wi1').woken.review!.session;
  const review = w.controlled.get(reviewSession)!;
  await until(() => w.heard(review, 'please review unit B'), 'review received mail');

  const startedAt = Date.now();
  review.emit({ type: 'background_task', taskId: 'sub-2', kind: 'agent', label: 'Quick check', status: 'running', startedAt });
  review.emit({ type: 'background_task', taskId: 'sub-2', kind: 'agent', label: 'Quick check', status: 'completed', startedAt });
  review.settle();
  const reviewHost = w.station.sessions.hosts.get(reviewSession)!;
  assert.equal(reviewHost.status().running, false);
  assert.equal(reviewHost.backgroundRunning, false);
  assert.equal(w.connection.guard.members('wi1').woken.review?.live, true);
  assert.equal(w.station.mailbox.pending([`session:${w.fixed('review')}`]).length, 0);

  build.settle();
  await tick(150);
  assert.deepEqual(w.endedEntries(), []);
  assert.equal(w.station.sessions.hosts.has(build.id), true);

  await w.stepReply('review', reviewSession, sent.id, 'unit B approved');
  await until(
    () => build.prompts.some(text => text.includes('unit B approved')) || build.delivers.some(text => text.includes('unit B approved')),
    'build woke on reply from idle live review',
  );
  assert.deepEqual(w.endedEntries(), []);
});

test('build settles immediately as ended_without_result when review exits without replying', async t => {
  const w = await ticketWorld(t);
  const build = await w.startStep('build');
  await w.stepSend('build', build.id, 'review', 'please review unit C');
  await until(() => Boolean(w.connection.guard.members('wi1').woken.review?.live), 'review woken');
  const reviewSession = w.connection.guard.members('wi1').woken.review!.session;
  const review = w.controlled.get(reviewSession)!;
  await until(() => w.heard(review, 'please review unit C'), 'review received mail');

  build.settle();
  await tick(80);
  assert.deepEqual(w.endedEntries(), []);

  review.settle();
  await until(() => w.connection.guard.members('wi1').woken.review?.live === false, 'review exited without replying');
  await until(() => w.endedEntries().length === 1, 'build settled after review exit');
  assert.equal(w.endedEntries()[0]?.kind, 'step.ended');
  assert.equal((w.endedEntries()[0] as { cause?: string }).cause, 'ended_without_result');
});

test('antigravity step running /step/run past silence window is not stalled and continues after command ends', async t => {
  const w = await ticketWorld(t, { silenceWindowMs: 120, stepTimeoutMs: 10_000, buildModel: 'antigravity:fixture/model' });
  const build = await w.startStep('build');
  build.record(acpToolStart('cmd-1'));
  build.record(acpToolDone('cmd-1'));
  const principal = { kind: 'step' as const, wi: 'wi1', session: build.id };
  const started = await w.connection.tools.call(principal, '/step/run', { phase: 'begin', argv: ['echo', 'long-check'] }) as { id: string };
  assert.equal(w.connection.tools.runningCommand(build.id), true);

  await tick(300);
  assert.equal(w.events.filter(event => event.kind === 'step.stalled').length, 0);
  assert.deepEqual(w.endedEntries(), []);
  assert.equal(w.station.sessions.hosts.has(build.id), true);

  await w.connection.tools.call(principal, '/step/run', { phase: 'end', id: started.id, exit: 0 });
  assert.equal(w.connection.tools.runningCommand(build.id), false);
  build.record(acpTextChunk('check passed'));
  assert.equal(w.station.sessions.hosts.has(build.id), true);

  const second = await w.connection.tools.call(principal, '/step/run', { phase: 'begin', argv: ['echo', 'final'] }) as { id: string };
  build.settle();
  await tick(100);
  assert.deepEqual(w.endedEntries(), []);
  assert.equal(w.station.sessions.hosts.has(build.id), true);
  await w.connection.tools.call(principal, '/step/run', { phase: 'end', id: second.id, exit: 0 });
  await until(() => w.endedEntries().length === 1, 'build reconsidered after final /step/run ended');
  assert.equal((w.endedEntries()[0] as { cause?: string }).cause, 'ended_without_result');
});

test('antigravity step running /step/run past step budget is still stopped by budget', async t => {
  const w = await ticketWorld(t, { silenceWindowMs: 80, stepTimeoutMs: 300, buildModel: 'antigravity:fixture/model' });
  const build = await w.startStep('build');
  build.record(acpToolStart('cmd-budget'));
  build.record(acpToolDone('cmd-budget'));
  const principal = { kind: 'step' as const, wi: 'wi1', session: build.id };
  await w.connection.tools.call(principal, '/step/run', { phase: 'begin', argv: ['sleep', '10'] });

  await tick(160);
  assert.equal(w.events.filter(event => event.kind === 'step.stalled').length, 0);
  assert.deepEqual(w.endedEntries(), []);

  await until(() => w.endedEntries().length === 1, 'budget stopped long /step/run');
  assert.equal(w.endedEntries()[0]?.kind, 'step.overtime');
  assert.equal(w.station.sessions.hosts.has(build.id), false);
});

test('unexplained silence wakes the butler with step.stalled for a formal step while closing a woken member', async t => {
  const w = await ticketWorld(t, { silenceWindowMs: 100, stepTimeoutMs: 10_000 });
  const build = await w.startStep('build');
  for (const line of piTurnWork()) build.record(line);

  await until(() => w.events.some(event => event.kind === 'step.stalled' && event.data.step === 'build'), 'formal step.stalled');
  const stall = w.events.find(event => event.kind === 'step.stalled' && event.data.step === 'build')!;
  assert.equal(stall.data.cause, 'model_hung');
  await tick(150);
  assert.deepEqual(w.endedEntries(), []);
  assert.equal(w.station.sessions.hosts.has(build.id), true);

  await w.stepSend('build', build.id, 'review', 'check this');
  await until(() => Boolean(w.connection.guard.members('wi1').woken.review?.live), 'review woken');
  const reviewSession = w.connection.guard.members('wi1').woken.review!.session;
  const review = w.controlled.get(reviewSession)!;
  await until(() => w.heard(review, 'check this'), 'review received mail');
  for (const line of piTurnWork()) review.record(line);

  await until(() => w.events.some(event => event.kind === 'member.failed' && event.data.step === 'review'), 'woken member.failed');
  assert.equal(w.connection.guard.members('wi1').woken.review?.live, false);
  assert.equal(w.station.sessions.hosts.has(reviewSession), false);
});

test('workflow runs wire /step/run command supervision and runningCommand into station stay checks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'runs-supervision-'));
  const ws = join(root, 'ws');
  const custom = join(root, 'host', 'custom-workflows', 'check');
  for (const dir of [ws, custom, join(root, 'config'), join(root, 'data'), join(root, 'host', 'runs')]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(root, 'config', 'config.toml'), `[host]\ndefault_models = ["antigravity:fixture/model"]\n[workspace."${ws}"]\nname = "ws"\n`, { mode: 0o600 });
  await writeFile(
    join(custom, 'LANE.md'),
    formatLane({
      format: 1,
      lane: 'check',
      summary: 'command check',
      acceptance: 'none',
      steps: [{ id: 'work', run: 'session', brief: 'work.md', access: { network: 'open' } }],
    }, 'body'),
  );
  await writeFile(join(custom, 'work.md'), '# Work\n');
  const controlled = new Map<string, Controllable>();
  const pi = makeControllableAdapter(controlled, 'pi');
  const antigravity = makeControllableAdapter(controlled, 'antigravity', 'acp');
  const station = stationServices(
    { state: join(root, 'state'), workspace: ws, adapters: { pi, claude: pi, antigravity } },
    undefined,
    () => {},
  );
  const c = engine(root, 'claude', ['antigravity:fixture/model']) as unknown as {
    cfg: { workflowsDir: string; supervision: { silenceWindowMs: number; toolWindowMs: number } };
    live: { getStepTimeout: () => bigint; getStallWindow: () => bigint };
  };
  c.cfg.workflowsDir = builtins;
  c.cfg.supervision.silenceWindowMs = 120;
  c.cfg.supervision.toolWindowMs = 600_000;
  c.live.getStepTimeout = () => 10_000_000_000n;
  c.live.getStallWindow = () => 0n;
  const runs = assembleRuns(station, new TokenRegistry(), () => c as never, { env: { HOME: root, PATH: process.env.PATH } });
  station.useRuns(runs);
  t.after(async () => {
    await runs.close().catch(() => {});
    for (const id of [...station.sessions.hosts.keys()]) await station.sessions.stop(owner, { id }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  assert.equal(typeof runs.tools.runningCommand, 'function');
  const opened = await runs.start({ name: 'check', workspace: ws });
  const events: { kind: string; data: Record<string, unknown> }[] = [];
  station.bus.subscribe([topics.run(RunsScope.hub, opened.id)], null, event => {
    if (!('reset' in event)) events.push({ kind: event.kind, data: event.data as Record<string, unknown> });
  });
  const started = await runs.call({ kind: 'user' }, '/agent/start', { wi: opened.id, role: 'step', step: 'work' }) as { session: string };
  const work = controlled.get(started.session)!;
  await until(() => work.prompts.length >= 1, 'workflow step prompt');
  work.record(acpToolStart('run-cmd-1'));
  work.record(acpToolDone('run-cmd-1'));
  const principal = { kind: 'step' as const, wi: opened.id, session: work.id };
  const cmd = await runs.call(principal, '/step/run', { phase: 'begin', argv: ['echo', 'check'] }) as { id: string };
  assert.equal(runs.tools.runningCommand?.(work.id), true);

  await tick(280);
  assert.equal(events.filter(event => event.kind === 'step.stalled').length, 0);
  assert.equal(station.sessions.hosts.has(work.id), true);

  work.settle();
  await tick(100);
  assert.equal(station.sessions.hosts.has(work.id), true);

  await runs.call(principal, '/step/run', { phase: 'end', id: cmd.id, exit: 0 });
  assert.equal(runs.tools.runningCommand?.(work.id), false);
  await until(
    () => runs.guard.ledger(opened.id).some(({ change }) => change.kind === 'step.ended' && change.cause === 'ended_without_result'),
    'workflow step reconsidered after /step/run ended',
  );
});
