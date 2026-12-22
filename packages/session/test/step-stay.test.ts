import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { sessions, type Adapter, type RuntimeInput, type SessionOptions, type StayRound } from '@polyforge/session/service';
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
  const settle = () => input!.onEvent(markTurn({ type: 'prompt_done' }, token));
  const frame = (event: Record<string, unknown>) => input!.onEvent(event);
  return { state, service, prompts, events, causes, settle, frame };
}

test('a step reply waits while someone can wake it and ends once when none can', { timeout: 15000 }, async t => {
  const asked: StayRound[] = [];
  let stay = true;
  const { state, service, prompts, causes, settle } = fixture(t, {
    stayRound(round) { asked.push(round); return stay; },
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  const running = service.turn(principal, { id, text: 'brief', dispatch: 'wi/demo/alpha', source: 'workflow-system' });
  await tick();
  assert.deepEqual(prompts, ['brief']);
  settle();
  await running;
  assert.equal(asked.length, 1);
  assert.deepEqual({ ...asked[0], token: 'x' }, { id, token: 'x', source: 'workflow-system',
    dispatch: 'wi/demo/alpha', text: 'brief', background: false });
  assert.deepEqual(causes, []);
  assert.equal(service.hosts.get(id)?.status().running, false);
  stay = false;
  service.reconsider(id);
  assert.deepEqual(causes, ['ended_without_result']);
  assert.equal(asked.length, 2);
  assert.equal(asked[1]!.background, false);
  service.reconsider(id);
  assert.deepEqual(causes, ['ended_without_result']);
  await service.stop(principal, { id });
});

test('ending a step round lets a pending reply start before it clears the old watch', { timeout: 15000 }, async t => {
  const { state, service, prompts, causes, settle } = fixture(t, { stayRound: () => false });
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
  assert.deepEqual(causes, ['ended_without_result']);
  await tick();
  assert.deepEqual(prompts, ['brief', 'next']);
  settle();
  await tick();
  assert.deepEqual(causes, ['ended_without_result', 'ended_without_result']);
  off();
  await service.stop(principal, { id });
});

test('a step with a background task waits until the task ends before ending the round', { timeout: 15000 }, async t => {
  const asked: StayRound[] = [];
  const { state, service, prompts, causes, settle, frame } = fixture(t, {
    stayRound(round) { asked.push(round); return false; },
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
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.background, true);
  frame({ type: 'background_task', taskId: 'bg-1', kind: 'bash', label: 'make', status: 'completed' });
  assert.deepEqual(causes, ['ended_without_result']);
  assert.equal(asked.length, 2);
  assert.equal(asked[1]!.background, false);
  service.reconsider(id);
  assert.deepEqual(causes, ['ended_without_result']);
  await service.stop(principal, { id });
});

test('promoting a replying step rebuilds its watch with fresh limits', { timeout: 15000 }, async t => {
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
