import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { harnessFacts } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import { sessions, type Adapter, type RuntimeInput } from '@polyforge/session/service';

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
        prompt(text) {
          prompts.push(text);
          input.onEvent({ type: 'agent_start' });
          if (text === 'block') input.onEvent({ type: 'extension_ui_request', id: 'native-1', method: 'confirm', title: 'ok?', message: 'ok?' });
          return new Promise<void>(resolve => gates.push(() => {
            input.onEvent({ type: 'prompt_done' });
            resolve();
          }));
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
      void service.admit({ id, text, source: sourceName }).then(result => {
        if (result.outcome === 'accepted') {
          off?.(); off = undefined;
          accepted.push(sourceName);
          void result.turn.done.then(resolve, reject);
        } else if (result.outcome === 'deferred') {
          off ??= service.onAvailable(id, sourceName, tryOpen);
        } else reject(new Error(result.reason));
      }, reject);
    };
    barrier.promise.then(tryOpen, reject);
  });
  const waiting = [source('workflow-system', 'sys'), source('user', 'human'), source('agent', 'mail')];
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

test('busy admission is deferred structured and abort still reaches the running turn', async t => {
  const state = mkdtempSync(join(tmpdir(), 'sessions-defer-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const aborted = Promise.withResolvers<void>();
  const prompts: string[] = [];
  let release!: () => void;
  let calls = 0;
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      return {
        prompt(text) {
          calls++; prompts.push(text);
          input.onEvent({ type: 'agent_start' });
          return text === 'hold' && calls === 1 ? new Promise<void>(resolve => { release = resolve; }) : Promise.resolve();
        },
        async abort() { input.onEvent({ type: 'prompt_done', aborted: true }); aborted.resolve(); release?.(); },
        close() {},
      };
    },
  };
  const service = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state });
  t.after(() => service.stop(principal, { id }));
  const held = service.turn(principal, { id, text: 'hold', source: 'user' });
  await new Promise<void>(resolve => setImmediate(resolve));
  const busy = await service.admit({ id, text: 'later', source: 'agent' });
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
