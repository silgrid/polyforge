import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { harnessFacts, reasonCode } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import { saveHandoverSettings } from '@polyforge/settings/host';
import { sessions, type Adapter, type RuntimeInput } from '@polyforge/session/host';

const principal = { kind: 'butler' } as const;

test('a step delivers and resumes on one durable timeline without persisting its launch environment', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  let started!: RuntimeInput;
  const adapter: Adapter = {
    available: async () => true,
    taskLaunch: async () => ({ binary: process.execPath }),
    async start(input) {
      started = input;
      return {
        async prompt(text) {
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          input.onEvent({ type: 'prompt_done' });
        },
        async abort() {}, close() {},
      };
    },
  };
  const options = { state, workspace: state, adapters: { pi: adapter, claude: adapter } };
  const operatorAgentDir = join(state, 'operator');
  mkdirSync(operatorAgentDir);
  writeFileSync(join(operatorAgentDir, 'models.json'), '{}');
  writeFileSync(join(operatorAgentDir, 'auth.json'), '{}');
  const harnessRoot = join(state, 'cells', 'demo');
  const bin = join(state, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'pf'), '', { mode: 0o755 });
  const profile = { kind: 'step', env: { PF_STEP: 'build' }, stepAgent: { harnessRoot, operatorAgentDir },
    commandPath: `/tools:${bin}`, stationPath: `${bin}:/other` } as const;
  const first = sessions(options);
  const { id } = await first.start(principal, { harness: 'pi', cwd: state, profile });
  assert.equal(started.dispatch?.env.PF_STEP, 'build');
  assert.equal(started.dispatch?.env.PATH, `${bin}:${dirname(process.execPath)}:/tools`);
  const agent = join(harnessRoot, 'step-agent');
  assert.equal(started.dispatch?.env.PI_CODING_AGENT_DIR, agent);
  assert.equal(readFileSync(join(agent, 'models.json'), 'utf8'), '{}');
  await first.deliver(principal, { id, text: 'first' });
  first.stop(principal, { id });
  const next = sessions(options);
  assert.doesNotMatch(JSON.stringify(next.list(principal)), /PF_STEP/);
  await assert.rejects(next.resume(principal, { id }));
  writeFileSync(join(operatorAgentDir, 'models.json'), '{"providers":{}}');
  await next.resume(principal, { id, profile: { ...profile, commandPath: '/changed' } });
  assert.equal(readFileSync(join(agent, 'models.json'), 'utf8'), '{"providers":{}}');
  assert.equal(started.dispatch?.env.PATH, `${bin}:${dirname(process.execPath)}:/changed`);
  await next.deliver(principal, { id, text: 'continued' });
  const page = next.history(principal, { id, tail: 1 });
  assert.equal(page.hasMore, true);
  assert.equal(page.rows[0]?.kind, 'message');
  assert.match(JSON.stringify(page.rows), /continued/);
  assert.match(JSON.stringify(next.history(principal, { id, before: page.before })), /first/);
  next.stop(principal, { id });
});

test('task admission refuses a harness whose facts deny task use before taskLaunch', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-task-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  let launches = 0;
  const adapter: Adapter = {
    available: async () => true,
    taskLaunch: async () => { launches++; return { binary: process.execPath }; },
    async start() { throw new Error('task admission should refuse before start'); },
  };
  const facts = {
    ...harnessFacts,
    claude: { ...harnessFacts.claude, uses: { ...harnessFacts.claude.uses, task: false } },
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter }, facts });
  await assert.rejects(service.tasks.run(principal, { harness: 'claude', cwd: state, env: {}, text: 'x' }),
    /does not support task/);
  assert.equal(launches, 0);
});

test('fork and edit capabilities follow injected facts for fixed harnesses', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-fork-facts-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const adapter: Adapter = { available: async () => true, async start() { throw new Error('not started'); } };
  const invoke = (service: ReturnType<typeof sessions>, id: string, input: Record<string, unknown>) =>
    service.command(principal, { session: service.store.sessions.get(id)!, input, images: [], verify() {}, admitWrite() {} });
  for (const [harness, displayName] of [['pi', 'Pi'], ['claude', 'Claude Code']] as const) {
    const facts = { ...harnessFacts, [harness]: { ...harnessFacts[harness],
      features: { ...harnessFacts[harness].features, fork: false } } };
    const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter }, facts });
    const { id } = service.store.create(harness, state);
    await assert.rejects(invoke(service, id, { type: 'fork', entryId: 'entry-0' }),
      (error: unknown) => error instanceof PfError && error.httpStatus === 400 && error.detail === `${displayName} does not support fork.`);
    await assert.rejects(invoke(service, id, { type: 'prompt', message: '改', editOf: 'entry-0' }),
      (error: unknown) => error instanceof PfError && error.httpStatus === 400 && error.detail === `${displayName} does not support message edit.`);
  }
  const defaults = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = defaults.store.create('pi', state);
  await assert.rejects(invoke(defaults, id, { type: 'fork', entryId: 'bad/id' }), /Invalid fork point\./);
  await assert.rejects(invoke(defaults, id, { type: 'prompt', message: '改', editOf: 'bad/id' }), /Invalid message to edit from\./);
});

test('simultaneous sources open in system, user, agent order once each and cancellation stays immediate', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-admit-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const prompts: string[] = [];
  const gates: (() => void)[] = [];
  const dialog = Promise.withResolvers<string>();
  let answers = 0;
  let aborts = 0;
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      return {
        async prompt(text) {
          prompts.push(text);
          input.onEvent({ type: 'agent_start' });
          if (text === 'block') input.onEvent({ type: 'extension_ui_request', id: 'native-1', method: 'confirm', title: 'ok?', message: 'ok?' });
          gates.push(() => input.onEvent({ type: 'prompt_done' }));
        },
        async answer() { answers++; },
        async abort() { aborts++; },
        close() {},
      };
    },
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state });
  let offDialog: (() => void) | undefined;
  t.after(() => { offDialog?.(); service.stop(principal, { id }); });
  offDialog = service.hosts.get(id)!.subscribe(event => {
    if (event.type === 'extension_ui_request' && typeof event.id === 'string') dialog.resolve(event.id);
  }, false);
  const blocker = service.turn(principal, { id, text: 'block', source: 'workflow-system' });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(prompts, ['block']);
  const barrier = Promise.withResolvers<void>();
  const accepted: string[] = [];
  const settled: Promise<void>[] = [];
  const source = (sourceName: 'workflow-system' | 'user' | 'agent', text: string) => new Promise<void>((resolve, reject) => {
    let off: (() => void) | undefined;
    const tryOpen = () => {
      try {
        void Promise.resolve(service.admit({ id, text, source: sourceName })).then(result => {
          if (result.outcome === 'accepted') {
            off?.(); off = undefined;
            accepted.push(sourceName);
            void result.turn.done.then(resolve, reject);
          } else if (result.outcome === 'deferred') {
            off ??= service.onAvailable(id, sourceName, tryOpen);
          } else reject(new Error(result.reason));
        }, reject);
      } catch (error) { reject(error); }
    };
    barrier.promise.then(tryOpen, reject);
  });
  const waiting = [source('agent', 'mail'), source('user', 'human'), source('workflow-system', 'sys')];
  barrier.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(accepted.length, 0);
  const requestId = await dialog.promise;
  await service.hosts.get(id)!.answer(requestId, { confirmed: true });
  assert.equal(answers, 1);
  gates.shift()!();
  await blocker;
  for (let i = 0; i < 3; i++) {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(prompts.length >= i + 2, `prompt ${i}`);
    gates.shift()!();
  }
  await Promise.all(waiting);
  assert.deepEqual(accepted, ['workflow-system', 'user', 'agent']);
  assert.deepEqual(prompts, ['block', 'sys', 'human', 'mail']);
  assert.equal(aborts, 0);
  assert.equal(answers, 1);
});

test('a card of questions takes one answer for each question, and stays until it has them', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-questions-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const dialog = Promise.withResolvers<string>();
  const questions = ['Which?', 'How many?', 'When?'].map(question => ({ question, options: [{ label: 'A' }, { label: 'B' }] }));
  const answered: unknown[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      return {
        async prompt() {
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'extension_ui_request', id: 'native-1', method: 'questions', title: '', questions });
        },
        async answer(id, value) { answered.push([id, value]); input.onEvent({ type: 'prompt_done' }); },
        async abort() {},
        close() {},
      };
    },
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state });
  let offDialog: (() => void) | undefined;
  t.after(() => { offDialog?.(); service.stop(principal, { id }); });
  offDialog = service.hosts.get(id)!.subscribe(event => {
    if (event.type === 'extension_ui_request') { assert.deepEqual(event.questions, questions); dialog.resolve(String(event.id)); }
  }, false);
  const turn = service.turn(principal, { id, text: 'ask', source: 'user' });
  const requestId = await dialog.promise;
  for (const wrong of [{ answers: ['A', 'B'] }, { answers: ['A', 'B', 'A', 'B'] }, { answers: ['A', ' ', 'B'] }, { answers: ['A', 1, 'B'] }, { value: 'A' }, { confirmed: true }]) {
    await assert.rejects(service.hosts.get(id)!.answer(requestId, wrong), (error: unknown) => error instanceof PfError && error.httpStatus === 400, JSON.stringify(wrong));
  }
  assert.deepEqual(answered, []);
  await service.hosts.get(id)!.answer(requestId, { answers: ['A', 'A, B', '明天'] });
  await turn;
  assert.deepEqual(answered, [['native-1', { answers: ['A', 'A, B', '明天'] }]]);
});

test('busy admission is deferred structured and abort still reaches the running turn', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-defer-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const aborted = Promise.withResolvers<void>();
  const prompts: string[] = [];
  let calls = 0;
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      return {
        async prompt(text) {
          calls++; prompts.push(text);
          input.onEvent({ type: 'agent_start' });
        },
        async abort() { input.onEvent({ type: 'prompt_done', aborted: true }); aborted.resolve(); },
        close() {},
      };
    },
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state });
  t.after(() => service.stop(principal, { id }));
  const held = service.turn(principal, { id, text: 'hold', source: 'user' });
  await new Promise<void>(resolve => setImmediate(resolve));
  const busy = service.admit({ id, text: 'later', source: 'agent' });
  assert.equal(busy instanceof Promise, false);
  assert.equal((busy as { outcome?: string }).outcome, 'deferred');
  assert.deepEqual(busy, { outcome: 'deferred', reason: 'session-busy', detail: '会话正在处理另一条命令，请稍后再试。' });
  await service.hosts.get(id)!.abort();
  await aborted.promise;
  await assert.rejects(held, PfError);
  assert.deepEqual(prompts, ['hold']);
});

test('concurrent resume of an ordinary session shares one runtime start', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-resume-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  let starts = 0;
  const started = Promise.withResolvers<void>();
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      starts++;
      if (starts > 1) await started.promise;
      return {
        async prompt(text) { input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          input.onEvent({ type: 'prompt_done' }); },
        async abort() {}, close() {},
      };
    },
  };
  const options = { state, workspace: state, adapters: { pi: adapter, claude: adapter } };
  const first = sessions(options);
  const { id } = await first.start(principal, { harness: 'pi', cwd: state });
  await first.stop(principal, { id });
  const next = sessions(options);
  const pending = Promise.all([next.resume(principal, { id }), next.resume(principal, { id })]);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(starts, 2);
  started.resolve();
  assert.equal((await pending)[0].id, id);
  assert.equal(starts, 2);
  next.stop(principal, { id });
});

test('agent and workflow-system inputs stay deferred while a turn runs and never use the runtime delivery path', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-sources-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const deliverCalls: string[] = [];
  let runtimeInput!: RuntimeInput;
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      runtimeInput = input;
      return {
        async prompt(text) {
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        },
        async deliver(text, mode) { deliverCalls.push(`${mode}:${text}`); },
        async abort() {}, close() {},
      };
    },
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state });
  t.after(() => service.stop(principal, { id }));
  await service.deliver(principal, { id, text: 'hold', sendId: 'hold-1' });
  assert.equal(service.hosts.get(id)?.status().running, true);
  const agent = await service.deliver(principal, { id, text: 'agent mail', source: 'agent', sendId: 'agent-1' });
  assert.deepEqual(agent, { accepted: false, deferred: true, reason: 'session-busy' });
  const system = await service.deliver(principal, { id, text: 'event batch', source: 'workflow-system', mode: 'steer', sendId: 'wf-1' });
  assert.deepEqual(system, { accepted: false, deferred: true, reason: 'session-busy' });
  const direct = service.admit({ id, text: 'agent steer', source: 'agent', mode: 'steer' });
  assert.equal(direct instanceof Promise, false);
  if (direct instanceof Promise) return;
  assert.equal(direct.outcome, 'deferred');
  assert.equal(direct.outcome === 'deferred' && direct.reason, 'session-busy');
  assert.equal(deliverCalls.length, 0);
  assert.equal(service.hosts.get(id)?.status().running, true);
  assert.equal(await service.deliver(principal, { id, text: 'human steer', source: 'user', mode: 'steer', sendId: 'user-1' }), 'queued');
  assert.equal(await service.deliver(principal, { id, text: 'owner note', sendId: 'user-2' }), 'queued');
  assert.deepEqual(deliverCalls, ['steer:human steer', 'steer:owner note']);
  assert.equal(service.hosts.get(id)?.status().running, true);
  runtimeInput.onEvent({ type: 'prompt_done' });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(service.hosts.get(id)?.status().running, false);
});

test('a lifecycle pause keeps ordinary waiters unnotified while internal turns run and release notifies them', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-lifecycle-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  let runtimeInput!: RuntimeInput;
  const prompts: string[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      runtimeInput = input;
      return {
        async prompt(text) {
          prompts.push(text);
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        },
        async abort() {}, close() {},
      };
    },
  };
  const gate = Promise.withResolvers<void>();
  const ended: string[] = [];
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, lifecycle: {
    ended(round) { ended.push(round.text); return gate.promise; },
  } });
  t.after(() => service.stop(principal, { id }));
  let notified = 0;
  const off = service.onAvailable(id, 'user', () => { notified++; });
  const first = service.admit({ id, text: 'first', sendId: 'first-1', source: 'user' });
  assert.equal(first instanceof Promise, false);
  if (first instanceof Promise) return;
  assert.equal(first.outcome, 'accepted');
  if (first.outcome !== 'accepted') return;
  await first.turn.submitted;
  runtimeInput.onEvent({ type: 'prompt_done' });
  await first.turn.done;
  assert.deepEqual(ended, ['first']);
  assert.equal(notified, 0);
  const during = service.admit({ id, text: 'during', source: 'user' });
  assert.equal(during instanceof Promise, false);
  assert.equal((during as { outcome?: string }).outcome, 'deferred');
  assert.deepEqual(during, { outcome: 'deferred', reason: 'lifecycle', detail: '会话正在切换，暂不受理普通输入。' });
  const internal = service.writeNote(id);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.match(prompts.at(-1)!, /^请写一份交接说明/);
  runtimeInput.onEvent({ type: 'prompt_done' });
  await internal;
  assert.equal(notified, 0);
  gate.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(notified, 1);
  off();
});


test('cancelling a waiting turn removes only its waiter and leaves the active turn running', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-cancel-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const prompts: string[] = [];
  let runtimeInput!: RuntimeInput;
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      runtimeInput = input;
      return {
        async prompt(text) {
          prompts.push(text);
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        },
        async abort() {}, close() {},
      };
    },
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state });
  t.after(() => service.stop(principal, { id }));
  const active = service.admit({ id, text: 'active', source: 'user' });
  assert.equal(active instanceof Promise, false);
  if (active instanceof Promise || active.outcome !== 'accepted') return;
  await active.turn.submitted;
  let activeSettled = false;
  void active.turn.done.then(() => { activeSettled = true; }, () => { activeSettled = true; });
  const controller = new AbortController();
  const waiting = service.turn(principal, { id, text: 'waiting', source: 'workflow-system' }, controller.signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(waiting, (error: Error) => error.name === 'AbortError');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(activeSettled, false);
  assert.equal(service.hosts.has(id), true);
  assert.equal(service.hosts.get(id)?.status().running, true);
  assert.deepEqual(prompts, ['active']);
  runtimeInput.onEvent({ type: 'prompt_done' });
  await active.turn.done;
  assert.equal(service.hosts.get(id)?.status().running, false);
});

test('an old runtime exit finishes its cleanup before the waiting turn is admitted', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-exit-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const inputs: RuntimeInput[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      inputs.push(input);
      return {
        async prompt(text) {
          input.onEvent({ type: 'agent_start' });
          if (text === 'waiting') input.onEvent({ type: 'agent_settled' });
        },
        async abort() {}, close() {},
      };
    },
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state });
  t.after(() => service.stop(principal, { id }));
  const active = service.admit({ id, text: 'active', source: 'user' });
  assert.equal(active instanceof Promise, false);
  if (active instanceof Promise || active.outcome !== 'accepted') return;
  await active.turn.submitted;
  const waiting = service.turn(principal, { id, text: 'waiting', source: 'workflow-system' });
  await new Promise<void>(resolve => setImmediate(resolve));
  inputs[0]!.onExit(new Error('old runtime exited'));
  await assert.rejects(active.turn.done, /exited/i);
  await waiting;
  assert.equal(inputs.length, 2);
  assert.equal(service.hosts.get(id)?.status().running, false);
});

test('control operations release queued waiters after their own settlement', async t => {
  for (const mode of ['abort', 'answer'] as const) {
    const state = mkdtempSync(join(tmpdir(), `sessions-control-${mode}-`));
    t.after(() => rmSync(state, { recursive: true, force: true }));
    let runtimeInput!: RuntimeInput;
    let token: string | undefined;
    const dialog = Promise.withResolvers<string>();
    const adapter: Adapter = {
      available: async () => true,
      async start(input) {
        runtimeInput = input;
        return {
          async prompt(text, _images, turnId) {
            token = turnId;
            input.onEvent({ type: 'agent_start' });
            if (text === 'ask') input.onEvent({ type: 'extension_ui_request', id: 'native-1', method: 'confirm', title: 'ok?', message: 'ok?' });
            if (text === 'waiting') input.onEvent({ type: 'agent_settled' });
          },
          async abort() { input.onEvent({ type: 'prompt_done', aborted: true }); },
          async answer() { input.onEvent({ type: 'prompt_done' }); },
          close() {},
        };
      },
    };
    const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
    const { id } = await service.start(principal, { harness: 'pi', cwd: state });
    t.after(() => service.stop(principal, { id }));
    const off = service.hosts.get(id)!.subscribe(event => {
      if (event.type === 'extension_ui_request' && typeof event.id === 'string') dialog.resolve(event.id);
    }, false);
    const active = service.admit({ id, text: mode === 'answer' ? 'ask' : 'active', source: 'user' });
    assert.equal(active instanceof Promise, false);
    if (active instanceof Promise || active.outcome !== 'accepted') return;
    await active.turn.submitted;
    const waiting = service.turn(principal, { id, text: 'waiting', source: 'workflow-system' });
    await new Promise<void>(resolve => setImmediate(resolve));
    if (mode === 'abort') await service.hosts.get(id)!.abort();
    else await service.hosts.get(id)!.answer(await dialog.promise, { confirmed: true });
    await waiting;
    if (mode === 'abort') await assert.rejects(active.turn.done, /aborted/);
    else await active.turn.done;
    off();
    assert.ok(token);
  }
});

test('a retiring slot exit admits the waiting turn and a late old exit leaves the new turn running', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-retire-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const inputs: RuntimeInput[] = [], prompts: string[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      inputs.push(input);
      return { async prompt(text) { prompts.push(text); input.onEvent({ type: 'agent_start' }); if (text === 'active') throw new Error('write failed'); },
        async abort() {}, close() {} };
    },
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state });
  t.after(() => service.stop(principal, { id }));
  const active = service.admit({ id, text: 'active', source: 'user' });
  assert.equal(active instanceof Promise, false);
  if (active instanceof Promise || active.outcome !== 'accepted') return;
  await assert.rejects(active.turn.submitted, /Runtime could not complete/);
  await assert.rejects(active.turn.done, /Runtime could not complete/);
  const waiting = service.turn(principal, { id, text: 'waiting', source: 'workflow-system' });
  await tick();
  assert.deepEqual(prompts, ['active']);
  inputs[0]!.onExit(new Error('retiring exit'));
  await tick();
  assert.deepEqual(prompts, ['active', 'waiting']);
  assert.equal(service.hosts.get(id)?.status().running, true);
  inputs[0]!.onExit(new Error('late exit'));
  inputs[0]!.onEvent({ type: 'prompt_done' });
  await tick();
  assert.equal(service.hosts.get(id)?.status().running, true);
  inputs[1]!.onEvent({ type: 'prompt_done' });
  await waiting;
  assert.equal(service.hosts.get(id)?.status().running, false);
});

async function idleSession(t: import('node:test').TestContext, more: Partial<Adapter> = {}) {
  const state = mkdtempSync(join(tmpdir(), 'sessions-idle-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const prompts: string[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      return {
        async prompt(text) {
          prompts.push(text);
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          input.onEvent({ type: 'prompt_done' });
        },
        async configure() {}, async abort() {}, close() { input.onExit(); },
      };
    },
    ...more,
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state });
  t.after(() => service.stop(principal, { id }));
  await service.turn(principal, { id, text: 'first', source: 'user' });
  const queue = (text: string) => {
    assert.equal((service.admit({ id, text, source: 'user' }) as { outcome: string }).outcome, 'deferred');
    const off = service.onAvailable(id, 'user', () => { off(); void service.admit({ id, text, source: 'user' }); });
  };
  const until = async (count: number) => {
    for (const end = Date.now() + 20_000; prompts.length < count; await tick()) assert.ok(Date.now() < end, `prompt ${count}`);
  };
  return { service, host: service.hosts.get(id)!, prompts, queue, until };
}

for (const outcome of ['done', 'failed'] as const) {
  test(`a message queued while the session forks goes once the fork is ${outcome}`, { timeout: 30_000 }, async t => {
    const { host, prompts, queue, until } = await idleSession(t);
    const gate = Promise.withResolvers<void>();
    const fork = host.fork(async () => gate.promise).catch(() => {});
    queue('queued');
    if (outcome === 'done') gate.resolve(); else gate.reject(new Error('disk full'));
    await fork;
    await until(2);
    assert.deepEqual(prompts, ['first', 'queued']);
  });
}

test('a message queued while the model changes goes once it changed', { timeout: 30_000 }, async t => {
  const model = { id: 'm1', provider: 'p' };
  const gate = Promise.withResolvers<void>();
  const { host, prompts, queue, until } = await idleSession(t, { catalog: async () => { await gate.promise; return { models: [model] } as never; } });
  const change = host.configureHarness({ model }, () => {});
  queue('queued');
  gate.resolve();
  await change;
  await until(2);
  assert.deepEqual(prompts, ['first', 'queued']);
});

test('a message queued while an earlier one is edited waits behind the edited one, and goes when the edit fails', { timeout: 30_000 }, async t => {
  const { host, prompts, queue, until } = await idleSession(t);
  const failing = Promise.withResolvers<{ resumeAt?: string }>();
  const failed = host.edit('edited', [], 'row', () => failing.promise, () => {}).catch(() => {});
  queue('queued');
  failing.reject(new Error('no such row'));
  await failed;
  await until(2);
  assert.deepEqual(prompts, ['first', 'queued']);
  const rewound = Promise.withResolvers<{ resumeAt?: string }>();
  const edit = host.edit('edited', [], 'row', () => rewound.promise, () => {});
  queue('behind');
  rewound.resolve({});
  await edit;
  await until(4);
  assert.deepEqual(prompts.slice(2), ['edited', 'behind']);
});

test('an input whose session stops under it is refused as session-stopped; one to a session with no process as not-running', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const adapter: Adapter = { available: async () => true, async start() { return { async prompt() {}, async abort() {}, close() {} }; } };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const preparing = Promise.withResolvers<void>(), gate = Promise.withResolvers<undefined>();
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, lifecycle: { prepare() { preparing.resolve(); return gate.promise; } } });
  const admitted = service.admit({ id, text: 'hello' });
  assert.ok(!(admitted instanceof Promise) && admitted.outcome === 'accepted');
  await preparing.promise;
  await service.stop(principal, { id });
  gate.resolve(undefined);
  await assert.rejects(admitted.turn.submitted, error => reasonCode(error) === 'session-stopped');
  await assert.rejects(service.deliver(principal, { id, text: 'later' }), error => reasonCode(error) === 'session-stopped');
  const refused = service.admit({ id, text: 'later' });
  assert.ok(!(refused instanceof Promise) && refused.outcome === 'refused' && refused.reason === 'not-running');
});

test('a letter waiting for a session stays through its stop and goes in once it runs again', { timeout: 30_000 }, async t => {
  const { service } = await idleSession(t, { async start(input) {
    return { async prompt(text) { if (text !== 'cut off') input.onEvent({ type: 'prompt_done' }); }, async abort() {}, close() { input.onExit(); } };
  } });
  const id = service.list(principal)[0]!.id;
  const cut = service.admit({ id, text: 'cut off', source: 'user' });
  assert.ok(!(cut instanceof Promise) && cut.outcome === 'accepted');
  const answers: string[] = [];
  const off = service.onAvailable(id, 'agent', () => {
    const result = service.admit({ id, text: 'letter', source: 'agent' }) as { outcome: string };
    answers.push(result.outcome);
    if (result.outcome === 'accepted') off();
  });
  await service.stop(principal, { id });
  await assert.rejects(cut.turn.done, /Session stopped/);
  assert.ok(answers.length && answers.every(outcome => outcome === 'refused'), answers.join());
  await service.resume(principal, { id });
  await service.turn(principal, { id, text: 'again', source: 'user' });
  assert.equal(answers.at(-1), 'accepted');
});

test('when the first waiter takes the turn on notifyAvailable, a later waiter is notified after that turn ends', { timeout: 30_000 }, async t => {
  let finishTurn = () => {};
  const prompts: string[] = [];
  const { service } = await idleSession(t, {
    async start(input) {
      return {
        async prompt(text) {
          prompts.push(text);
          if (text === 'first') input.onEvent({ type: 'prompt_done' });
          else finishTurn = () => input.onEvent({ type: 'prompt_done' });
        },
        async abort() {},
        close() { input.onExit(); },
      };
    },
  });
  const id = service.list(principal)[0]!.id;
  const first = service.admit({ id, text: 'busy', source: 'user' });
  assert.ok(!(first instanceof Promise) && first.outcome === 'accepted');
  await first.turn.submitted;

  const calls: string[] = [];
  const offFirst = service.onAvailable(id, 'user', () => {
    calls.push('first');
    offFirst();
    const res = service.admit({ id, text: 'from-first', source: 'user' });
    assert.ok(!(res instanceof Promise) && res.outcome === 'accepted');
  });
  const offSecond = service.onAvailable(id, 'agent', () => {
    calls.push('second');
    offSecond();
    const res = service.admit({ id, text: 'from-second', source: 'agent' });
    assert.ok(!(res instanceof Promise) && res.outcome === 'accepted');
  });

  finishTurn();
  await first.turn.done;
  assert.deepEqual(calls, ['first']);
  for (let i = 0; i < 50 && prompts.at(-1) !== 'from-first'; i++) await tick();
  assert.equal(prompts.at(-1), 'from-first');

  finishTurn();
  for (let i = 0; i < 50 && prompts.at(-1) !== 'from-second'; i++) await tick();
  assert.deepEqual(calls, ['first', 'second']);
  assert.equal(prompts.at(-1), 'from-second');
  finishTurn();
});

test('a step turn truncated while background work runs waits for it and reports output_truncated only once truly done', { timeout: 10_000 }, async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-step-truncated-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  let runtimeInput!: RuntimeInput;
  const published: { kind: string; cause?: unknown }[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      runtimeInput = input;
      return {
        async prompt() { input.onEvent({ type: 'agent_start' }); },
        async abort() {},
        close() { input.onExit(); },
      };
    },
  };
  const service = sessions({
    state,
    workspace: state,
    adapters: { pi: adapter, claude: adapter },
    publish(_topic, kind, data) {
      if (kind === 'step.ended') published.push({ kind, cause: data.cause });
    },
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, profile: { kind: 'step', env: {} } });
  t.after(() => service.stop(principal, { id }));
  const turn = service.admit({ id, text: 'run step', source: 'workflow-system' });
  assert.ok(!(turn instanceof Promise) && turn.outcome === 'accepted');
  await turn.turn.submitted;
  runtimeInput.onEvent({ type: 'background_task', taskId: 'bg-1', kind: 'bash', label: 'npm test', status: 'running' });
  runtimeInput.onEvent({ type: 'agent_settled', aborted: false, truncated: true });
  await turn.turn.done;
  assert.deepEqual(published, [], 'step must keep waiting while background work runs');
  runtimeInput.onEvent({ type: 'background_task', taskId: 'bg-1', kind: 'bash', label: 'npm test', status: 'completed' });
  for (let i = 0; i < 60 && !published.length; i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(published, [{ kind: 'step.ended', cause: 'output_truncated' }]);
});

test('a truncated interactive turn keeps doing and skips auto-handover without rejecting', { timeout: 10_000 }, async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-truncated-doing-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  let runtimeInput!: RuntimeInput;
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      runtimeInput = input;
      return {
        async prompt(text) {
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          input.onEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } });
        },
        async abort() {},
        close() { input.onExit(); },
      };
    },
  };
  const settings = saveHandoverSettings(state, { auto: true, messages: 1, megabytes: 0 });
  const service = sessions({
    state,
    workspace: state,
    adapters: { pi: adapter, claude: adapter },
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state });
  t.after(() => service.stop(principal, { id }));
  const saved = service.store.sessions.get(id)!;
  service.store.update(saved, { doing: '定时巡检', shortSince: settings.since });
  const truncated = service.admit({ id, text: '定时巡检', source: 'user' });
  assert.ok(!(truncated instanceof Promise) && truncated.outcome === 'accepted');
  await truncated.turn.submitted;
  runtimeInput.onEvent({ type: 'agent_settled', aborted: false, truncated: true });
  await truncated.turn.done;
  for (let i = 0; i < 50 && !service.store.tally(service.store.sessions.get(id)!); i++) await tick();
  assert.equal(service.store.sessions.get(id)?.doing, '定时巡检');
  assert.equal(service.rows(principal).sessions.find(row => row.id === id)?.handover?.step, undefined);

  const normal = service.admit({ id, text: '继续', source: 'user' });
  assert.ok(!(normal instanceof Promise) && normal.outcome === 'accepted');
  await normal.turn.submitted;
  runtimeInput.onEvent({ type: 'agent_settled', aborted: false });
  await normal.turn.done;
  for (let i = 0; i < 50 && !service.store.tally(service.store.sessions.get(id)!); i++) await tick();
  assert.equal(service.store.sessions.get(id)?.doing, undefined);
  assert.equal(service.rows(principal).sessions.find(row => row.id === id)?.handover?.step, 'waiting');
});

test('deleting a running session with a queued turn removes it without restarting and rejects the queued turn', { timeout: 30_000 }, async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-erase-queued-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const prompts: string[] = [];
  const started = Promise.withResolvers<void>();
  let starts = 0;
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      starts++;
      return {
        async prompt(text) {
          prompts.push(text);
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          started.resolve();
        },
        async abort() {},
        close() { setImmediate(() => input.onExit()); },
      };
    },
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state });
  t.after(() => { if (service.store.sessions.has(id)) return service.stop(principal, { id }); });

  const running = service.turn(principal, { id, text: 'first' }).catch(() => undefined);
  await started.promise;
  const queued = service.turn(principal, { id, text: 'queued' }).catch(error => error);

  const deleted = await service.erase(principal, { id, removeWorktrees: false });
  await running;

  assert.deepEqual(deleted, { ok: true, sessionId: id });
  assert.equal(service.store.sessions.has(id), false);
  assert.equal(starts, 1);
  assert.deepEqual(prompts, ['first']);

  const outcome = await Promise.race([queued, delay(2_000, 'timeout', { ref: false })]);
  assert.ok(
    outcome instanceof PfError
      && ((outcome.httpStatus === 409 && outcome.detail === '会话已归档。')
        || (outcome.httpStatus === 404 && outcome.detail === 'Session not found.')),
    `unexpected queued turn outcome: ${String(outcome)}`,
  );
});

test('dropping a session via removeUnused or idle erase wakes queued turns and onAvailable waiters immediately', { timeout: 30_000 }, async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-drop-waiters-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      return {
        async prompt(text) {
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          input.onEvent({ type: 'prompt_done' });
        },
        async abort() {},
        close() { input.onExit(); },
      };
    },
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });

  const hold = Promise.withResolvers<void>();
  t.after(() => hold.resolve());
  const held = await service.start(principal, { harness: 'pi', cwd: state, lifecycle: { hold: hold.promise } });
  const waiting = service.turn(principal, { id: held.id, text: 'waiting' }).catch(error => error);
  service.removeUnused(principal, { id: held.id });

  const heldOutcome = await Promise.race([waiting, delay(500, 'timeout', { ref: false })]);
  assert.ok(
    heldOutcome instanceof PfError
      && heldOutcome.httpStatus === 404
      && heldOutcome.detail === 'Session not found.',
    `unexpected removeUnused waiter outcome: ${String(heldOutcome)}`,
  );
  hold.resolve();

  const idle = service.store.create('pi', state);
  let seenPresent: boolean | undefined;
  const off = service.onAvailable(idle.id, 'user', () => {
    seenPresent = service.store.sessions.has(idle.id);
    off();
  });
  await service.erase(principal, { id: idle.id, removeWorktrees: false });
  assert.equal(seenPresent, false);
});

test('deleting a session that fails before removal restores archived for unarchived sessions and preserves archived for archived ones', { timeout: 30_000 }, async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-erase-rollback-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      return {
        async prompt() {},
        async abort() {},
        close() { input.onExit(); },
      };
    },
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });

  const fresh = await service.start(principal, { harness: 'pi', cwd: state });
  const freshGate = Promise.withResolvers<void>();
  const freshLocked = Promise.withResolvers<void>();
  const freshFork = service.hosts.get(fresh.id)!.fork(async () => {
    freshLocked.resolve();
    await freshGate.promise;
  });
  await freshLocked.promise;
  t.after(async () => {
    freshGate.resolve();
    await freshFork.catch(() => undefined);
    if (service.store.sessions.has(fresh.id)) await service.stop(principal, { id: fresh.id });
  });
  await assert.rejects(
    service.erase(principal, { id: fresh.id, removeWorktrees: false }),
    error => error instanceof PfError && error.httpStatus === 409,
  );
  assert.equal(service.store.sessions.get(fresh.id)?.archived, undefined);
  freshGate.resolve();
  await freshFork;

  const already = await service.start(principal, { harness: 'pi', cwd: state });
  await service.patch(principal, { id: already.id, archived: true });
  assert.equal(service.store.sessions.get(already.id)?.archived, true);
  const alreadyGate = Promise.withResolvers<void>();
  const alreadyLocked = Promise.withResolvers<void>();
  const alreadyFork = service.hostFor(service.store.sessions.get(already.id)!).fork(async () => {
    alreadyLocked.resolve();
    await alreadyGate.promise;
  });
  await alreadyLocked.promise;
  t.after(async () => {
    alreadyGate.resolve();
    await alreadyFork.catch(() => undefined);
    if (service.store.sessions.has(already.id)) await service.stop(principal, { id: already.id });
  });
  await assert.rejects(
    service.erase(principal, { id: already.id, removeWorktrees: false }),
    error => error instanceof PfError && error.httpStatus === 409,
  );
  assert.equal(service.store.sessions.get(already.id)?.archived, true);
  alreadyGate.resolve();
  await alreadyFork;
});

test('re-archiving after restoring a session whose first archive is still stopping persists archived without stopping twice', { timeout: 30_000 }, async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-restore-rearchive-'));
  const stopping = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let closes = 0;
  const adapter: Adapter = {
    available: async () => true,
    async start({ onEvent, onExit }) {
      return {
        async prompt(text) {
          onEvent({ type: 'agent_start' });
          onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          started.resolve();
        },
        async abort() {},
        close() {
          closes++;
          stopping.resolve();
          void release.promise.then(() => onExit());
        },
      };
    },
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const owner = { kind: 'user' } as const;
  const { id } = await service.start(owner, { cwd: state, harness: 'pi' });
  t.after(async () => {
    release.resolve();
    await service.stop(owner, { id }).catch(() => undefined);
    rmSync(state, { recursive: true, force: true });
  });

  const running = service.turn(owner, { id, text: 'start' }).catch(() => undefined);
  await started.promise;

  const firstArchive = service.patch(owner, { id, archived: true });
  await stopping.promise;
  assert.equal(service.store.sessions.get(id)?.archived, true);

  const restored = await service.patch(owner, { id, archived: false });
  assert.equal(restored.archived, false);

  const secondArchive = service.patch(owner, { id, archived: true });
  release.resolve();
  const [, latest] = await Promise.all([firstArchive, secondArchive, running]);

  assert.equal(latest.ok, true);
  assert.equal(latest.archived, true);
  assert.equal(service.store.sessions.get(id)?.archived, true);
  assert.equal(closes, 1);
});
