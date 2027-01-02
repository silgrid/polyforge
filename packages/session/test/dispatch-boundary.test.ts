import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { sessions, type Adapter, type NextDispatchInput, type RuntimeInput } from '@polyforge/session/host';
import { markTurn } from '../src/adapters/types.ts';

const principal = { kind: 'butler' } as const;
const timeout = 15000;
const profile = { kind: 'step' as const, env: {} };
const tick = () => setImmediate();

type FakeOptions = {
  failText?: string;
  abortToken?: () => string | undefined;
  abortSilent?: boolean;
  abortGate?: Promise<void>;
  quiet?: boolean;
  truncated?: boolean;
};

function fakeRuntime(t: TestContext, options: FakeOptions = {}) {
  const prompts: { text: string; token: string; images: number }[] = [];
  const tokens: string[] = [];
  let input!: RuntimeInput;
  let closed = false;
  const adapter: Adapter = {
    available: async () => true,
    async start(started) {
      input = started;
      const runtime = {
        continuable: true as const,
        async prompt(text: string, images?: readonly unknown[], token?: string) {
          prompts.push({ text, token: token ?? '', images: images?.length ?? 0 });
          if (token) tokens.push(token);
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          if (options.failText === text) throw new Error('write failed');
          if (!options.quiet) queueMicrotask(() => {
            if (!closed) input.onEvent(markTurn({ type: 'prompt_done', ...(options.truncated ? { truncated: true } : {}) }, token));
          });
        },
        async abort() {
          if (options.abortGate) await options.abortGate;
          if (options.abortSilent) return;
          const token = options.abortToken ? options.abortToken() : tokens.at(-1);
          input.onEvent(markTurn({ type: 'prompt_done', aborted: true }, token));
        },
        close() { closed = true; },
      };
      return runtime;
    },
  };
  return { adapter, prompts, tokens, input: () => input, isClosed: () => closed };
}

const userRows = (service: ReturnType<typeof sessions>, id: string) =>
  service.history(principal, { id, tail: 30 }).rows.filter(row => row.kind === 'message' && row.message.role === 'user');

test('a continuable step continues with the next dispatch input, confirms its sendId and keeps the tracker running', { timeout }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const fake = fakeRuntime(t);
  const requests: { id: string; token: string; dispatch?: string }[] = [];
  let first!: PromiseWithResolvers<NextDispatchInput | undefined>;
  let second!: PromiseWithResolvers<NextDispatchInput | undefined>;
  let calls = 0;
  const state = mkdtempSync(join(tmpdir(), 'boundary-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const events: string[] = [];
  const service = sessions({ state, workspace: state, adapters: { pi: fake.adapter, claude: fake.adapter },
    limits: { silenceWindowMs: 600_000, stepTimeoutMs: 0 },
    publish: (_topic, kind) => { events.push(kind); },
    takeNextForDispatch: async request => {
      requests.push(request);
      calls++;
      if (calls === 1) { first = Promise.withResolvers(); return first.promise; }
      second = Promise.withResolvers();
      return second.promise;
    } });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  t.after(() => service.stop(principal, { id }));
  const running = service.turn(principal, { id, text: 'brief', sendId: 'brief-1', dispatch: 'wi/demo/fix', source: 'workflow-system' });
  await t.waitFor(() => assert.equal(calls, 1), { timeout: 20_000 });
  assert.equal(requests[0]!.id, id);
  assert.equal(requests[0]!.dispatch, 'wi/demo/fix');
  assert.equal(requests[0]!.token, fake.tokens[0]);
  assert.equal(service.progress(id)?.ageSec, 0);
  t.mock.timers.tick(1000);
  assert.equal(service.progress(id)?.ageSec, 1);
  first.resolve({ text: 'next-1', sendId: 'next-1' });
  await t.waitFor(() => assert.equal(fake.prompts.length, 2), { timeout: 20_000 });
  assert.equal(fake.prompts[1]!.text, 'next-1');
  assert.equal(fake.prompts[1]!.token, fake.tokens[0]);
  await t.waitFor(() => assert.equal(calls, 2), { timeout: 20_000 });
  t.mock.timers.tick(1000);
  assert.equal(service.progress(id)?.ageSec, 2);
  second.resolve(undefined);
  await running;
  assert.equal(fake.prompts.length, 2);
  assert.equal(events.filter(kind => kind === 'step.ended').length, 1);
  const rows = userRows(service, id).map(row => row.kind === 'message' && row.message.requestId);
  assert.deepEqual(rows, ['brief-1', 'next-1']);
});

test('a handoff before the boundary settles once with no continuation', { timeout }, async t => {
  const fake = fakeRuntime(t);
  const active = false;
  const state = mkdtempSync(join(tmpdir(), 'boundary-handoff-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const events: string[] = [];
  const service = sessions({ state, workspace: state, adapters: { pi: fake.adapter, claude: fake.adapter },
    publish: (_topic, kind) => { events.push(kind); },
    takeNextForDispatch: async () => active ? { text: 'never' } : undefined });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  t.after(() => service.stop(principal, { id }));
  await service.turn(principal, { id, text: 'brief', dispatch: 'wi/demo/fix', source: 'workflow-system' });
  assert.equal(fake.prompts.length, 1);
  assert.equal(events.filter(kind => kind === 'step.ended').length, 1);
});

test('a continuation write failure discards the early echo and settles once', { timeout }, async t => {
  const fake = fakeRuntime(t, { failText: 'bad-next' });
  const state = mkdtempSync(join(tmpdir(), 'boundary-fail-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const events: string[] = [];
  const service = sessions({ state, workspace: state, adapters: { pi: fake.adapter, claude: fake.adapter },
    publish: (_topic, kind) => { events.push(kind); },
    takeNextForDispatch: async () => ({ text: 'bad-next', sendId: 'bad-id' }),
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  t.after(() => service.stop(principal, { id }));
  await assert.rejects(service.turn(principal, { id, text: 'brief', sendId: 'brief-1', dispatch: 'wi/demo/fix', source: 'workflow-system' }),
    /Session stopped|Runtime could not complete|HTTP-/);
  assert.equal(fake.prompts.length, 2);
  assert.equal(events.filter(kind => kind === 'step.ended').length, 1);
  const rows = userRows(service, id).map(row => row.kind === 'message' && row.message.requestId);
  assert.deepEqual(rows, ['brief-1']);
});

test('cancelling during a pending boundary finishes once and ignores the late next input', { timeout }, async t => {
  let token: string | undefined;
  const fake = fakeRuntime(t, { abortToken: () => token });
  const gate = Promise.withResolvers<NextDispatchInput | undefined>();
  const state = mkdtempSync(join(tmpdir(), 'boundary-abort-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const events: string[] = [];
  const service = sessions({ state, workspace: state, adapters: { pi: fake.adapter, claude: fake.adapter },
    publish: (_topic, kind) => { events.push(kind); },
    takeNextForDispatch: async () => { token = fake.tokens.at(-1); return gate.promise; },
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  t.after(() => service.stop(principal, { id }));
  const running = service.turn(principal, { id, text: 'brief', dispatch: 'wi/demo/fix', source: 'workflow-system' });
  await t.waitFor(() => assert.equal(fake.tokens.length, 1), { timeout: 20_000 });
  await new Promise(resolve => setTimeout(resolve, 10));
  await service.hosts.get(id)!.abort();
  await assert.rejects(running, /aborted|stopped/);
  assert.equal(events.filter(kind => kind === 'step.ended').length, 1);
  gate.resolve({ text: 'late-next' });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fake.prompts.length, 1);
});

test('a step silence timeout while the boundary waits reports stalled and stopping ignores the late next input', { timeout }, async t => {
  const fake = fakeRuntime(t, { quiet: true });
  const gate = Promise.withResolvers<NextDispatchInput | undefined>();
  const state = mkdtempSync(join(tmpdir(), 'boundary-timeout-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const events: { kind: string; cause?: unknown }[] = [];
  const service = sessions({ state, workspace: state, adapters: { pi: fake.adapter, claude: fake.adapter },
    limits: { silenceWindowMs: 50, stepTimeoutMs: 0, stallWindowMs: -1 },
    publish: (_topic, kind, data) => { events.push({ kind, cause: data.cause }); },
    takeNextForDispatch: async () => gate.promise,
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  t.after(() => service.stop(principal, { id }));
  const running = service.turn(principal, { id, text: 'brief', dispatch: 'wi/demo/fix', source: 'workflow-system' });
  void running.catch(() => {});
  await t.waitFor(() => assert.equal(fake.prompts.length, 1), { timeout: 20_000 });
  fake.input().onEvent(markTurn({ type: 'prompt_done' }, fake.tokens[0]));
  await t.waitFor(() => assert.ok(events.some(e => e.kind === 'step.stalled' || e.kind === 'step.ended')), { timeout: 20_000 });
  assert.deepEqual(events.filter(e => e.kind === 'step.stalled').map(e => e.cause), ['model_hung']);
  assert.equal(events.filter(e => e.kind === 'step.ended').length, 0);
  assert.equal(service.hosts.has(id), true);
  await service.stop(principal, { id });
  await assert.rejects(running, /stopped/i);
  gate.resolve({ text: 'late-next' });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fake.prompts.length, 1);
});


test('cancelling a boundary whose runtime sends no terminal settles aborted once and ignores late results', { timeout }, async t => {
  const fake = fakeRuntime(t, { abortSilent: true });
  const gate = Promise.withResolvers<NextDispatchInput | undefined>();
  const state = mkdtempSync(join(tmpdir(), 'boundary-abort-silent-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const events: string[] = [];
  const settled: Record<string, unknown>[] = [];
  const service = sessions({ state, workspace: state, adapters: { pi: fake.adapter, claude: fake.adapter },
    publish: (_topic, kind) => { events.push(kind); },
    takeNextForDispatch: async () => gate.promise,
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  t.after(() => service.stop(principal, { id }));
  const off = service.subscribe(principal, { id }, event => {
    if (event.type === 'prompt_done' || event.type === 'agent_settled') settled.push(event);
  });
  const running = service.turn(principal, { id, text: 'brief', dispatch: 'wi/demo/fix', source: 'workflow-system' });
  await t.waitFor(() => assert.equal(fake.tokens.length, 1), { timeout: 20_000 });
  await new Promise(resolve => setTimeout(resolve, 10));
  await service.hosts.get(id)!.abort();
  await assert.rejects(running, /aborted/);
  assert.equal(service.hosts.get(id)?.status().running, false);
  assert.equal(settled.length, 1);
  assert.equal(events.filter(kind => kind === 'step.ended').length, 1);
  gate.resolve({ text: 'late-next' });
  await new Promise(resolve => setTimeout(resolve, 10));
  fake.input().onEvent(markTurn({ type: 'prompt_done' }, fake.tokens[0]));
  fake.input().onEvent(markTurn({ type: 'agent_settled', aborted: false }, fake.tokens[0]));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fake.prompts.length, 1);
  assert.equal(settled.length, 1);
  off();
});

for (const sync of [false, true]) {
  test(`a busy-boundary step overtime ${sync ? 'found when the next request starts' : 'event'} never sends the late next input`, { timeout }, async t => {
    const fake = fakeRuntime(t, { quiet: true });
    const gate = Promise.withResolvers<NextDispatchInput | undefined>();
    const state = mkdtempSync(join(tmpdir(), `boundary-overtime-${sync}-`));
    t.after(() => rmSync(state, { recursive: true, force: true }));
    const events: string[] = [];
    const service = sessions({ state, workspace: state, adapters: { pi: fake.adapter, claude: fake.adapter },
      limits: { silenceWindowMs: 600_000, stepTimeoutMs: 50, stallWindowMs: -1 },
      publish: (_topic, kind) => { events.push(kind); },
      takeNextForDispatch: async () => gate.promise,
    });
    const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
    t.after(() => service.stop(principal, { id }));
    const running = service.turn(principal, { id, text: 'brief', dispatch: 'wi/demo/fix', source: 'workflow-system' });
    await t.waitFor(() => assert.equal(fake.prompts.length, 1), { timeout: 20_000 });
    fake.input().onEvent(markTurn({ type: 'prompt_done' }, fake.tokens[0]));
    if (sync) { const base = Date.now(); while (Date.now() - base < 70) {} }
    else await t.waitFor(() => assert.ok(events.includes('step.overtime')), { timeout: 20_000 });
    gate.resolve({ text: 'late-next' });
    await running;
    assert.equal(fake.prompts.length, 1);
    assert.ok(events.includes('step.overtime'));
    assert.equal(events.filter(kind => kind === 'step.ended').length, 1);
  });
}

test('a delayed abort ack and early normal terminal settle a boundary aborted once', { timeout }, async t => {
  for (const mode of ['next-first', 'normal-first'] as const) {
    const abortGate = Promise.withResolvers<void>(), next = Promise.withResolvers<NextDispatchInput | undefined>();
    const fake = fakeRuntime(t, { abortGate: abortGate.promise });
    const state = mkdtempSync(join(tmpdir(), `boundary-abort-late-${mode}-`));
    t.after(() => rmSync(state, { recursive: true, force: true }));
    const events: string[] = [], settled: Record<string, unknown>[] = [];
    let waiting = false;
    const service = sessions({ state, workspace: state, adapters: { pi: fake.adapter, claude: fake.adapter },
      publish: (_topic, kind) => { events.push(kind); },
      takeNextForDispatch: async () => { waiting = true; return next.promise; } });
    const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile }); t.after(() => service.stop(principal, { id }));
    service.subscribe(principal, { id }, event => { if (event.type === 'prompt_done' || event.type === 'agent_settled') settled.push(event); });
    const outcome = service.turn(principal, { id, text: 'brief', dispatch: 'wi/demo/fix', source: 'workflow-system' })
      .then(() => 'normal', (error: Error) => error.message);
    await t.waitFor(() => assert.equal(waiting, true), { timeout: 20_000 });
    const normal = () => fake.input().onEvent(markTurn({ type: 'prompt_done' }, fake.tokens[0]));
    const abort = service.hosts.get(id)!.abort();
    if (mode === 'next-first') { next.resolve({ text: 'late-next' }); await tick(); normal(); }
    else { normal(); next.resolve({ text: 'late-next' }); }
    assert.match(await outcome, /aborted/);
    abortGate.resolve(); await abort; normal(); await tick();
    assert.equal(fake.prompts.length, 1);
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.aborted, true);
    assert.equal(events.filter(kind => kind === 'step.ended').length, 1);
  }
});

test('a continuable step truncated at the output limit with no next input records how failed alongside output_truncated', { timeout }, async t => {
  const fake = fakeRuntime(t, { truncated: true });
  const state = mkdtempSync(join(tmpdir(), 'boundary-truncated-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const ended: Record<string, unknown>[] = [];
  const service = sessions({
    state,
    workspace: state,
    adapters: { pi: fake.adapter, claude: fake.adapter },
    publish: (_topic, kind, data) => { if (kind === 'step.ended') ended.push(data); },
    takeNextForDispatch: async () => undefined,
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile });
  t.after(() => service.stop(principal, { id }));
  await service.turn(principal, { id, text: 'brief', dispatch: 'wi/demo/fix', source: 'workflow-system' });
  assert.equal(ended.length, 1);
  assert.equal(ended[0]!.cause, 'output_truncated');
  const turnDir = join(state, 'turns');
  const files = readdirSync(turnDir).filter(name => name.endsWith('.jsonl'));
  const rows = files.flatMap(name => readFileSync(join(turnDir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { how?: string }));
  const endRow = rows.findLast(row => 'how' in row);
  assert.equal(endRow?.how, 'failed');
});
