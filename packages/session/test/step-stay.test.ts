import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { sessions, type Adapter, type RuntimeInput, type SessionOptions } from '@polyforge/session/service';
import { markTurn } from '../src/adapters/types.ts';

const principal = { kind: 'butler' } as const;
const profile = { kind: 'step' as const, env: {} };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture(t: TestContext, options: Partial<SessionOptions> = {}) {
  const state = mkdtempSync(join(tmpdir(), 'step-stay-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  let input: RuntimeInput | undefined;
  let token = '';
  const prompts: string[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start(started) {
      input = started;
      return {
        async prompt(text, _images, turnToken) {
          prompts.push(text);
          token = turnToken ?? '';
          started.onEvent({ type: 'agent_start' });
          started.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        },
        async abort() {},
        close() {},
      };
    },
  };
  const events: string[] = [];
  const causes: (string | undefined)[] = [];
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter },
    publish(_topic, kind, data) {
      events.push(kind);
      if (kind === 'step.ended') causes.push(data.cause as string | undefined);
    },
    ...options });
  t.after(async () => { for (const id of [...service.hosts.keys()]) await service.stop(principal, { id }); });
  const settle = () => input!.onEvent(markTurn({ type: 'prompt_done' }, token));
  const frame = (event: Record<string, unknown>) => input!.onEvent(event);
  const record = (event: Record<string, unknown>) => input!.onRecord?.(JSON.stringify(event));
  const wake = () => {
    frame({ type: 'agent_start' });
    frame({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'wake' }] } });
  };
  const nativeSettle = () => frame({ type: 'agent_settled' });
  const exit = (error = new Error('gone')) => input!.onExit(error);
  return { state, service, prompts, events, causes, settle, frame, record, wake, nativeSettle, exit };
}

test('a step reply waits while someone can wake it and ends once when none can', { timeout: 15000 }, async t => {
  const asked: string[] = [];
  let stay = true;
  const { state, service, prompts, causes, settle } = fixture(t, {
    stayRound(id) { asked.push(id); return stay; },
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  const running = service.turn(principal, { id, text: 'brief', dispatch: 'wi/demo/alpha', source: 'workflow-system' });
  await tick();
  assert.deepEqual(prompts, ['brief']);
  settle();
  await running;
  assert.deepEqual(asked, [id]);
  assert.deepEqual(causes, []);
  assert.equal(service.hosts.get(id)?.status().running, false);
  stay = false;
  service.reconsider(id);
  assert.deepEqual(causes, ['ended_without_result']);
  assert.deepEqual(asked, [id, id]);
  service.reconsider(id);
  assert.deepEqual(causes, ['ended_without_result']);
  await service.stop(principal, { id });
});

test('ending a step round clears its watch and publishes before admitting a pending reply', { timeout: 15000 }, async t => {
  const { state, service, prompts, causes, settle } = fixture(t, { stayRound: () => false });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  let wakes = 0;
  const outcomes: string[] = [];
  let causesAtAdmit = -1;
  const off = service.onAvailable(id, 'agent', () => {
    if (wakes++) return;
    causesAtAdmit = causes.length;
    const next = service.admit({ id, text: 'next', source: 'agent' });
    assert.equal(next instanceof Promise, false);
    if (!(next instanceof Promise) && next.outcome === 'accepted') {
      outcomes.push(next.outcome);
      void next.turn.done.catch(() => {});
    }
  });
  const first = service.turn(principal, { id, text: 'brief', source: 'workflow-system' });
  await tick();
  settle();
  await first;
  assert.equal(causesAtAdmit, 1);
  assert.deepEqual(outcomes, ['accepted']);
  assert.deepEqual(causes, ['ended_without_result']);
  await tick();
  assert.deepEqual(prompts, ['brief', 'next']);
  settle();
  await tick();
  assert.deepEqual(causes, ['ended_without_result', 'ended_without_result']);
  off();
  await service.stop(principal, { id });
});

test('a background task ending leaves a wake grace before the step is judged', { timeout: 15000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const asked: string[] = [];
  const { state, service, prompts, causes, settle, frame } = fixture(t, {
    stayRound(id) { asked.push(id); return false; },
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  const running = service.turn(principal, { id, text: 'brief', source: 'workflow-system' });
  await tick();
  assert.deepEqual(prompts, ['brief']);
  frame({ type: 'background_task', taskId: 'bg-1', kind: 'bash', label: 'make', status: 'running' });
  assert.equal(service.hosts.get(id)?.status().background, 1);
  settle();
  await running;
  assert.deepEqual(causes, []);
  assert.deepEqual(asked, [id]);
  frame({ type: 'background_task', taskId: 'bg-1', kind: 'bash', label: 'make', status: 'completed' });
  assert.deepEqual(causes, []);
  t.mock.timers.tick(1999);
  assert.deepEqual(causes, []);
  t.mock.timers.tick(1);
  assert.deepEqual(causes, ['ended_without_result']);
  assert.deepEqual(asked, [id, id]);
  service.reconsider(id);
  assert.deepEqual(causes, ['ended_without_result']);
  await service.stop(principal, { id });
});

test('a background completion can start its own wake reply before the step ends', { timeout: 15000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, service, causes, settle, frame, wake, nativeSettle } = fixture(t, { stayRound: () => false });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  const running = service.turn(principal, { id, text: 'brief', source: 'workflow-system' });
  await tick();
  frame({ type: 'background_task', taskId: 'bg-1', kind: 'bash', label: 'make', status: 'running' });
  settle();
  await running;
  frame({ type: 'background_task', taskId: 'bg-1', kind: 'bash', label: 'make', status: 'completed' });
  t.mock.timers.tick(500);
  wake();
  assert.equal(service.hosts.get(id)?.status().running, true);
  t.mock.timers.tick(2000);
  assert.deepEqual(causes, []);
  assert.equal(service.hosts.get(id)?.status().running, true);
  nativeSettle();
  assert.deepEqual(causes, ['ended_without_result']);
  frame({ type: 'prompt_done' });
  assert.deepEqual(causes, ['ended_without_result']);
  await service.stop(principal, { id });
});

test('a second background completion during the wake reply does not end it mid-reply', { timeout: 15000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, service, causes, settle, frame, wake, nativeSettle } = fixture(t, { stayRound: () => false });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  const running = service.turn(principal, { id, text: 'brief', source: 'workflow-system' });
  await tick();
  frame({ type: 'background_task', taskId: 'bg-1', kind: 'bash', label: 'one', status: 'running' });
  frame({ type: 'background_task', taskId: 'bg-2', kind: 'bash', label: 'two', status: 'running' });
  settle();
  await running;
  frame({ type: 'background_task', taskId: 'bg-1', kind: 'bash', label: 'one', status: 'completed' });
  t.mock.timers.tick(500);
  wake();
  frame({ type: 'background_task', taskId: 'bg-2', kind: 'bash', label: 'two', status: 'completed' });
  t.mock.timers.tick(2000);
  assert.deepEqual(causes, []);
  assert.equal(service.hosts.get(id)?.status().running, true);
  nativeSettle();
  assert.deepEqual(causes, []);
  t.mock.timers.tick(1999);
  assert.deepEqual(causes, []);
  t.mock.timers.tick(1);
  assert.deepEqual(causes, ['ended_without_result']);
  await service.stop(principal, { id });
});

test('a spontaneous wake reply asks stay once when it ends and ignores the duplicate end', { timeout: 15000 }, async t => {
  const asked: string[] = [];
  let stay = true;
  const { state, service, causes, settle, frame, wake, nativeSettle } = fixture(t, {
    stayRound(id) { asked.push(id); return stay; },
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  const running = service.turn(principal, { id, text: 'brief', source: 'workflow-system' });
  await tick();
  settle();
  await running;
  assert.deepEqual(asked, [id]);
  stay = false;
  wake();
  assert.equal(service.hosts.get(id)?.status().running, true);
  nativeSettle();
  assert.deepEqual(causes, ['ended_without_result']);
  assert.deepEqual(asked, [id, id]);
  frame({ type: 'prompt_done' });
  assert.deepEqual(causes, ['ended_without_result']);
  assert.deepEqual(asked, [id, id]);
  await service.stop(principal, { id });
});

test('a staying round admits a new reply during settlement without ending it later', { timeout: 15000 }, async t => {
  const asked: string[] = [];
  let stay = true;
  const { state, service, prompts, causes, settle } = fixture(t, {
    stayRound(id) { asked.push(id); return stay; },
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  let wakes = 0;
  const outcomes: string[] = [];
  const off = service.onAvailable(id, 'agent', () => {
    if (wakes++) return;
    const next = service.admit({ id, text: 'next', source: 'agent' });
    assert.equal(next instanceof Promise, false);
    if (!(next instanceof Promise) && next.outcome === 'accepted') {
      outcomes.push(next.outcome);
      void next.turn.done.catch(() => {});
    }
  });
  const first = service.turn(principal, { id, text: 'brief', source: 'workflow-system' });
  await tick();
  settle();
  await first;
  assert.deepEqual(outcomes, ['accepted']);
  assert.deepEqual(prompts, ['brief', 'next']);
  assert.deepEqual(causes, []);
  assert.deepEqual(asked, [id]);
  service.reconsider(id);
  assert.deepEqual(causes, []);
  stay = false;
  settle();
  await tick();
  assert.deepEqual(causes, ['ended_without_result']);
  assert.deepEqual(asked, [id, id]);
  service.reconsider(id);
  assert.deepEqual(causes, ['ended_without_result']);
  off();
  await service.stop(principal, { id });
});

test('an idle wait outlives the no-output limit and a wake restores the active watch', { timeout: 15000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, service, prompts, causes, settle, record } = fixture(t, {
    stayRound: () => true,
    limits: { silenceWindowMs: 100, modelErrorGraceMs: 100, stepTimeoutMs: 0, toolWindowMs: 0, stallWindowMs: -1 },
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  const running = service.turn(principal, { id, text: 'brief', source: 'workflow-system' });
  await tick();
  record({ type: 'agent_end', messages: [] });
  settle();
  await running;
  t.mock.timers.tick(500);
  assert.deepEqual(causes, []);
  assert.equal(service.hosts.has(id), true);
  const next = service.admit({ id, text: 'wake', source: 'agent' });
  assert.equal(next instanceof Promise, false);
  if (next instanceof Promise || next.outcome !== 'accepted') return;
  void next.turn.done.catch(() => {});
  await tick();
  assert.deepEqual(prompts, ['brief', 'wake']);
  t.mock.timers.tick(100);
  assert.deepEqual(causes, ['model_hung']);
  await service.stop(principal, { id });
});

test('a waiting step exits once with exit_other when its process leaves', { timeout: 15000 }, async t => {
  const { state, service, causes, settle, exit } = fixture(t, { stayRound: () => true });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  const running = service.turn(principal, { id, text: 'brief', source: 'workflow-system' });
  await tick();
  settle();
  await running;
  exit();
  exit();
  assert.deepEqual(causes, ['exit_other']);
  await service.stop(principal, { id });
});

test('a queued delivery is notified when a spontaneous wake reply ends while waiting', { timeout: 15000 }, async t => {
  const { state, service, causes, settle, wake, nativeSettle } = fixture(t, { stayRound: () => true });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  const first = service.turn(principal, { id, text: 'brief', source: 'workflow-system' });
  await tick();
  settle();
  await first;
  wake();
  assert.equal(service.hosts.get(id)?.status().running, true);
  let notified = 0;
  const off = service.onAvailable(id, 'agent', () => { notified++; });
  nativeSettle();
  assert.equal(notified, 1);
  assert.deepEqual(causes, []);
  off();
  await service.stop(principal, { id });
});

test('a wake timer carried across a queued next reply still gives the background completion its grace', { timeout: 15000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, service, prompts, causes, settle, frame } = fixture(t, { stayRound: () => false });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  let wakes = 0;
  const outcomes: string[] = [];
  const off = service.onAvailable(id, 'agent', () => {
    if (wakes++) return;
    const next = service.admit({ id, text: 'next', source: 'agent' });
    assert.equal(next instanceof Promise, false);
    if (!(next instanceof Promise) && next.outcome === 'accepted') {
      outcomes.push(next.outcome);
      void next.turn.done.catch(() => {});
    }
  });
  const running = service.turn(principal, { id, text: 'brief', source: 'workflow-system' });
  await tick();
  frame({ type: 'background_task', taskId: 'bg-1', kind: 'bash', label: 'make', status: 'running' });
  frame({ type: 'background_task', taskId: 'bg-1', kind: 'bash', label: 'make', status: 'completed' });
  settle();
  await running;
  assert.deepEqual(outcomes, ['accepted']);
  await tick();
  assert.deepEqual(prompts, ['brief', 'next']);
  settle();
  await tick();
  assert.deepEqual(causes, []);
  t.mock.timers.tick(1999);
  assert.deepEqual(causes, []);
  t.mock.timers.tick(1);
  assert.deepEqual(causes, ['ended_without_result']);
  off();
  await service.stop(principal, { id });
});

test('a reply admitted during settlement keeps its active watch and times out as model_hung', { timeout: 15000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, service, prompts, causes, settle, record } = fixture(t, {
    stayRound: () => true,
    limits: { silenceWindowMs: 100, modelErrorGraceMs: 100, stepTimeoutMs: 0, toolWindowMs: 0, stallWindowMs: -1 },
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  let wakes = 0;
  const outcomes: string[] = [];
  const off = service.onAvailable(id, 'agent', () => {
    if (wakes++) return;
    const next = service.admit({ id, text: 'next', source: 'agent' });
    assert.equal(next instanceof Promise, false);
    if (!(next instanceof Promise) && next.outcome === 'accepted') {
      outcomes.push(next.outcome);
      void next.turn.done.catch(() => {});
    }
  });
  const first = service.turn(principal, { id, text: 'brief', source: 'workflow-system' });
  await tick();
  record({ type: 'agent_end', messages: [] });
  settle();
  await first;
  assert.deepEqual(outcomes, ['accepted']);
  await tick();
  assert.deepEqual(prompts, ['brief', 'next']);
  assert.deepEqual(causes, []);
  t.mock.timers.tick(100);
  assert.deepEqual(causes, ['model_hung']);
  off();
  await service.stop(principal, { id });
});

test('a spontaneous wake reply restores the active watch and times out as model_hung', { timeout: 15000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { state, service, causes, settle, record, wake } = fixture(t, {
    stayRound: () => true,
    limits: { silenceWindowMs: 100, modelErrorGraceMs: 100, stepTimeoutMs: 0, toolWindowMs: 0, stallWindowMs: -1 },
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  const first = service.turn(principal, { id, text: 'brief', source: 'workflow-system' });
  await tick();
  record({ type: 'agent_end', messages: [] });
  settle();
  await first;
  t.mock.timers.tick(250);
  assert.deepEqual(causes, []);
  wake();
  assert.equal(service.hosts.get(id)?.status().running, true);
  t.mock.timers.tick(100);
  assert.deepEqual(causes, ['model_hung']);
  await service.stop(principal, { id });
});

test('promoting a replying step updates its watch limits in place', { timeout: 15000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let budget = 500;
  const queried: number[] = [];
  const { state, service, prompts, events } = fixture(t, {
    limits() { queried.push(budget); return { stepTimeoutMs: budget, silenceWindowMs: 0, toolWindowMs: 0, modelErrorGraceMs: 0, stallWindowMs: -1 }; },
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  const running = service.turn(principal, { id, text: 'brief', source: 'workflow-system' });
  await tick();
  assert.deepEqual(prompts, ['brief']);
  assert.deepEqual(queried, [500]);
  t.mock.timers.tick(300);
  budget = 0;
  service.promote(id);
  assert.deepEqual(queried, [500, 0]);
  t.mock.timers.tick(1000);
  assert.equal(events.includes('step.overtime'), false);
  assert.equal(events.includes('step.ended'), false);
  await service.stop(principal, { id });
  await assert.rejects(running, PfError);
});
