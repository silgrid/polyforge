import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { sessions, type Adapter, type RuntimeInput } from '@polyforge/session/service';
import { markTurn } from '../src/adapters/types.ts';

const principal = { kind: 'user' } as const;
const timeout = 15000;
const tick = () => setImmediate();
const userEcho = (text: string) => ({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
const messageRows = (service: ReturnType<typeof sessions>, id: string) =>
  service.history(principal, { id, tail: 50 }).rows.filter((row) => row.kind === 'message');

function fixture(t: TestContext, adapter: Adapter, options: { step?: boolean } = {}) {
  const state = mkdtempSync(join(tmpdir(), 'receipts-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const events: Record<string, unknown>[] = [];
  return {
    state, service, events,
    async start(harness: 'pi' | 'claude') {
      const { id } = await service.start(principal, { harness, cwd: state,
        ...(options.step ? { profile: { kind: 'step' as const, env: {} } } : {}) });
      const off = service.hosts.get(id)!.subscribe(event => events.push(event), false);
      t.after(() => { off(); service.stop(principal, { id }); });
      return id;
    },
  };
}

for (const harness of ['pi', 'claude'] as const) {
  test(`${harness} keeps an early user echo out of history until the prompt write succeeds, and drops it on failure`, { timeout }, async t => {
    const gate = Promise.withResolvers<void>();
    let fail = false;
    let runtimeInput!: RuntimeInput;
    const adapter: Adapter = {
      available: async () => true,
      async start(input) {
        runtimeInput = input;
        return {
          prompt(text) {
            input.onEvent({ type: 'agent_start' });
            input.onEvent(userEcho(text));
            return fail ? Promise.reject(new Error('write failed')) : gate.promise.then(() => undefined);
          },
          async abort() {}, close() {},
        };
      },
    };
    const f = fixture(t, adapter);
    const id = await f.start(harness);
    const first = f.service.deliver(principal, { id, text: 'early', sendId: 'req-early' });
    await tick();
    assert.equal(f.events.some(event => event.type === 'message_end'), false);
    assert.equal(messageRows(f.service, id).length, 0);
    gate.resolve();
    await first;
    const echo = f.events.find(event => event.type === 'message_end' && (event.message as { role?: string })?.role === 'user');
    assert.equal((echo?.message as { requestId?: string })?.requestId, 'req-early');
    assert.equal(messageRows(f.service, id).filter(row => row.kind === 'message' && row.message.requestId === 'req-early').length, 1);
    runtimeInput.onEvent({ type: 'prompt_done' });
    await tick();
    fail = true;
    const lost = f.service.admit({ id, text: 'lost', sendId: 'req-lost', source: 'agent' });
    assert.equal(lost instanceof Promise, false);
    if (lost instanceof Promise || lost.outcome !== 'accepted') return assert.fail('admit not accepted');
    await assert.rejects(lost.turn.submitted, /Runtime could not complete/);
    await assert.rejects(lost.turn.done, /Runtime could not complete/);
    const retry = await f.service.deliver(principal, { id, text: 'lost again', sendId: 'req-lost-2', source: 'agent' })
      .then(value => value, error => error);
    assert.notEqual((retry as { accepted?: boolean }).accepted, true);
    await tick();
    assert.equal(f.events.some(event => event.type === 'message_end'
      && (event.message as { requestId?: string })?.requestId === 'req-lost'), false);
    assert.equal(messageRows(f.service, id).filter(row => row.kind === 'message' && row.message.requestId === 'req-lost').length, 0);
    assert.ok(f.events.some(event => event.type === 'prompt_error'));
    assert.ok(f.events.some(event => event.type === 'prompt_done'));
  });

  test(`${harness} drops an early delivery echo when the runtime refuses and confirms a queued one only at its echo`, { timeout }, async t => {
    let runtimeInput!: RuntimeInput;
    const delivers = new Map<string, PromiseWithResolvers<void>>();
    let failNext = false;
    const adapter: Adapter = {
      available: async () => true,
      async start(input) {
        runtimeInput = input;
        return {
          async prompt(text) { input.onEvent({ type: 'agent_start' }); input.onEvent(userEcho(text)); },
          deliver(text) {
            if (failNext) {
              failNext = false;
              input.onEvent(userEcho(text));
              return Promise.reject(new Error('delivery refused'));
            }
            const waiting = Promise.withResolvers<void>();
            delivers.set(text, waiting);
            return waiting.promise;
          },
          async abort() {}, close() {},
        };
      },
    };
    const f = fixture(t, adapter);
    const id = await f.start(harness);
    await f.service.deliver(principal, { id, text: 'base', sendId: 'base-1' });
    runtimeInput.onEvent(userEcho('echo-base'));
    await tick();
    failNext = true;
    await assert.rejects(f.service.deliver(principal, { id, text: 'bad', mode: 'steer', sendId: 'steer-bad' }), /did not confirm/);
    await tick();
    assert.equal(f.events.some(event => event.type === 'message_end'
      && (event.message as { requestId?: string })?.requestId === 'steer-bad'), false);
    assert.equal(messageRows(f.service, id).filter(row => row.kind === 'message' && row.message.requestId === 'steer-bad').length, 0);
    const ok = f.service.deliver(principal, { id, text: 'later', mode: 'steer', sendId: 'steer-ok' });
    await tick();
    assert.equal(f.events.some(event => event.type === 'message_end'
      && (event.message as { requestId?: string })?.requestId === 'steer-ok'), false);
    delivers.get('later')!.resolve();
    await ok;
    assert.equal(messageRows(f.service, id).filter(row => row.kind === 'message' && row.message.requestId === 'steer-ok').length, 0);
    runtimeInput.onEvent(userEcho('later'));
    await tick();
    assert.equal(messageRows(f.service, id).filter(row => row.kind === 'message' && row.message.requestId === 'steer-ok').length, 1);
    runtimeInput.onEvent({ type: 'prompt_done' });
    await tick();
  });

  test(`${harness} holds an early delivery echo and settlement together until delivery succeeds or fails`, { timeout }, async t => {
    let runtimeInput!: RuntimeInput;
    let token = '';
    const gates = new Map<string, PromiseWithResolvers<void>>();
    let failNext = false;
    const adapter: Adapter = {
      available: async () => true,
      async start(input) {
        runtimeInput = input;
        return {
          async prompt(text, _images, turnId) {
            token = turnId ?? '';
            input.onEvent({ type: 'agent_start' });
            input.onEvent(userEcho(text));
          },
          deliver(text) {
            input.onEvent(userEcho(text));
            input.onEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] } });
            input.onEvent(markTurn({ type: 'prompt_done' }, token));
            if (failNext) { failNext = false; return Promise.reject(new Error('delivery refused')); }
            const gate = Promise.withResolvers<void>();
            gates.set(text, gate);
            return gate.promise;
          },
          async abort() {}, close() {},
        };
      },
    };
    const state = mkdtempSync(join(tmpdir(), 'receipts-early-settle-'));
    t.after(() => rmSync(state, { recursive: true, force: true }));
    const events: string[] = [];
    const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter },
      publish: (_topic, kind) => { events.push(kind); } });
    const { id } = await service.start(principal, { harness, cwd: state, profile: { kind: 'step', env: {} } });
    t.after(() => service.stop(principal, { id }));
    const roles: string[] = [];
    const subscribe = service.hosts.get(id)!.subscribe(event => { if (event.type === 'message_end') roles.push(String((event.message as { role?: string })?.role)); }, false);
    await service.deliver(principal, { id, text: 'base', sendId: 'base-1' });
    const ok = service.deliver(principal, { id, text: 'early-ok', mode: 'steer', sendId: 'steer-ok' });
    await tick();
    assert.deepEqual(roles, ['user']);
    assert.equal(events.filter(kind => kind === 'step.ended').length, 0);
    gates.get('early-ok')!.resolve();
    assert.equal(await ok, 'queued');
    await tick();
    assert.deepEqual(roles, ['user', 'user', 'assistant']);
    assert.deepEqual(messageRows(service, id).map(row => row.kind === 'message' && row.message.role), ['user', 'user', 'assistant']);
    assert.equal(messageRows(service, id).filter(row => row.kind === 'message' && row.message.requestId === 'steer-ok').length, 1);
    assert.equal(events.filter(kind => kind === 'step.ended').length, 1);
    subscribe();
    const stateFail = mkdtempSync(join(tmpdir(), 'receipts-early-fail-'));
    t.after(() => rmSync(stateFail, { recursive: true, force: true }));
    const eventsFail: string[] = [];
    const failed = sessions({ state: stateFail, workspace: stateFail, adapters: { pi: adapter, claude: adapter },
      publish: (_topic, kind) => { eventsFail.push(kind); } });
    const { id: failId } = await failed.start(principal, { harness, cwd: stateFail, profile: { kind: 'step', env: {} } });
    t.after(() => failed.stop(principal, { id: failId }));
    await failed.deliver(principal, { id: failId, text: 'base', sendId: 'base-f' });
    failNext = true;
    await assert.rejects(failed.deliver(principal, { id: failId, text: 'early-bad', mode: 'steer', sendId: 'steer-bad' }),
      /did not confirm/);
    await tick();
    assert.equal(messageRows(failed, failId).filter(row => row.kind === 'message' && row.message.requestId === 'steer-bad').length, 0);
    assert.equal(eventsFail.filter(kind => kind === 'step.ended').length, 1);
    void runtimeInput;
  });

  test(`${harness} pairs same-text send IDs in registration order and drops unclaimed sends at turn end`, { timeout }, async t => {
    let runtimeInput!: RuntimeInput;
    const adapter: Adapter = {
      available: async () => true,
      async start(input) {
        runtimeInput = input;
        return {
          async prompt(text) { input.onEvent({ type: 'agent_start' }); input.onEvent(userEcho(text)); },
          async deliver() {},
          async abort() {}, close() {},
        };
      },
    };
    const f = fixture(t, adapter);
    const id = await f.start(harness);
    await f.service.deliver(principal, { id, text: 'open', sendId: 'open-1' });
    await f.service.deliver(principal, { id, text: 'same words', mode: 'steer', sendId: 'steer-1' });
    await f.service.deliver(principal, { id, text: 'same words', mode: 'steer', sendId: 'steer-2' });
    runtimeInput.onEvent(userEcho('same words'));
    runtimeInput.onEvent(userEcho('same words'));
    await tick();
    const ids = messageRows(f.service, id).filter(row => row.kind === 'message' && row.message.requestId)
      .map(row => row.kind === 'message' && row.message.requestId);
    assert.deepEqual(ids, ['open-1', 'steer-1', 'steer-2']);
    await f.service.deliver(principal, { id, text: 'tail', mode: 'steer', sendId: 'tail-1' });
    await f.service.deliver(principal, { id, text: 'tail', mode: 'steer', sendId: 'tail-2' });
    runtimeInput.onEvent(userEcho('tail'));
    runtimeInput.onEvent({ type: 'prompt_done' });
    await tick();
    const after = messageRows(f.service, id).filter(row => row.kind === 'message' && row.message.requestId)
      .map(row => row.kind === 'message' && row.message.requestId);
    assert.deepEqual(after, ['open-1', 'steer-1', 'steer-2', 'tail-1']);
  });

  test(`${harness} ignores a stale settlement from an earlier turn and accepts its own`, { timeout }, async t => {
    const tokens: string[] = [];
    let runtimeInput!: RuntimeInput;
    const adapter: Adapter = {
      available: async () => true,
      async start(input) {
        runtimeInput = input;
        return {
          async prompt(_text, _images, token) {
            input.onEvent({ type: 'agent_start' });
            tokens.push(token ?? '');
          },
          async abort() {}, close() {},
        };
      },
    };
    const f = fixture(t, adapter);
    const id = await f.start(harness);
    const first = await f.service.admit({ id, text: 'first', sendId: 'first-1', source: 'user' });
    assert.equal(first.outcome, 'accepted');
    if (first.outcome !== 'accepted') return;
    await first.turn.submitted;
    runtimeInput.onEvent(markTurn({ type: 'prompt_done' }, tokens[0]));
    await first.turn.done;
    const second = await f.service.admit({ id, text: 'second', sendId: 'second-1', source: 'user' });
    assert.equal(second.outcome, 'accepted');
    if (second.outcome !== 'accepted') return;
    await second.turn.submitted;
    let settled = false;
    void second.turn.done.then(() => { settled = true; }, () => { settled = true; });
    runtimeInput.onEvent(markTurn({ type: 'agent_settled', aborted: false }, tokens[0]));
    await tick();
    assert.equal(settled, false);
    assert.equal(f.service.hosts.get(id)?.status().running, true);
    runtimeInput.onEvent(markTurn({ type: 'prompt_done' }, tokens[1]));
    await second.turn.done;
    assert.equal(settled, true);
  });

  test(`${harness} closes a turn started by itself and survives a late exit from the previous runtime`, { timeout }, async t => {
    const inputs: RuntimeInput[] = [];
    const tokens: string[] = [];
    const adapter: Adapter = {
      available: async () => true,
      async start(input) {
        inputs.push(input);
        return {
          async prompt(_text, _images, token) {
            input.onEvent({ type: 'agent_start' });
            if (token) tokens.push(token);
          },
          async abort() {}, close() {},
        };
      },
    };
    const f = fixture(t, adapter);
    const id = await f.start(harness);
    inputs[0]!.onEvent({ type: 'agent_start' });
    inputs[0]!.onEvent({ type: 'agent_settled', aborted: false });
    await tick();
    assert.ok(f.events.some(event => event.type === 'agent_settled'));
    assert.equal(f.service.hosts.get(id)?.status().running, false);
    const held = await f.service.admit({ id, text: 'held', sendId: 'held-1', source: 'user' });
    assert.equal(held.outcome, 'accepted');
    if (held.outcome !== 'accepted') return;
    await held.turn.submitted;
    await f.service.stop(principal, { id });
    await assert.rejects(held.turn.done, /stopped/);
    await f.service.resume(principal, { id });
    const next = await f.service.admit({ id, text: 'next', sendId: 'next-1', source: 'user' });
    assert.equal(next.outcome, 'accepted');
    if (next.outcome !== 'accepted') return;
    await next.turn.submitted;
    let settled = false;
    void next.turn.done.then(() => { settled = true; }, () => { settled = true; });
    inputs[0]!.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'late' }] } });
    inputs[0]!.onEvent({ type: 'prompt_done' });
    inputs[0]!.onExit(new Error('late exit'));
    await tick();
    assert.equal(settled, false);
    assert.equal(f.service.hosts.get(id)?.status().running, true);
    inputs[1]!.onEvent(markTurn({ type: 'prompt_done' }, tokens.at(-1)));
    await next.turn.done;
    assert.equal(f.service.hosts.get(id)?.status().running, false);
  });
}

test('Pi settles once with duplicate settlement events and also finishes from prompt_done alone', { timeout }, async t => {
  let prompts = 0;
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      return {
        async prompt(_text, _images, token) {
          prompts++;
          input.onEvent({ type: 'agent_start' });
          if (prompts === 1) input.onEvent(markTurn({ type: 'agent_settled', aborted: false }, token));
          input.onEvent(markTurn({ type: 'prompt_done' }, token));
        },
        async abort() {}, close() {},
      };
    },
  };
  const state = mkdtempSync(join(tmpdir(), 'receipts-pi-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const events: string[] = [];
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter },
    publish: (_topic, kind) => { events.push(kind); }, limits: {} });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile: { kind: 'step', env: {} } });
  t.after(() => service.stop(principal, { id }));
  await service.turn(principal, { id, text: 'first' });
  await service.turn(principal, { id, text: 'second' });
  assert.equal(events.filter(kind => kind === 'step.ended').length, 2);
});
