// carries: packages/session/src/host*.ts, apps/station/src/faces/sessions.ts, packages/contract/src/session-tools.ts, packages/session/src/adapters/fixtures/pi.mjs
// carries: packages/session/src/adapters/pi.ts, packages/session/src/adapters/claude.ts, packages/session/src/adapters/claude-options.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { presets } from '../src/access/index.ts';
import type { SessionCommand } from '@polyforge/contract';
import type { Adapter, RuntimeInput } from '../src/adapters/types.ts';
import { PfError } from '@polyforge/kernel';
import { SessionHost } from '../src/host.ts';
import { SessionStore, type SessionKind } from '../src/store.ts';

async function heldStart(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'station-held-start-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const workspace = join(dir, 'work');
  await mkdir(workspace);
  const store = new SessionStore(join(dir, 'state'));
  const { id } = store.create('pi', workspace);
  const starts: PromiseWithResolvers<void>[] = [];
  const prompts: string[] = [];
  const configured: unknown[] = [];
  const listed: SessionCommand[] = [{ name: 'review', source: 'extension' }];
  const adapter: Adapter = {
    available: async () => true,
    catalog: async () => ({ models: [{ provider: 'fixture', id: 'pi-fast', name: 'Pi Fast' }] }),
    async start(input) {
      const gate = Promise.withResolvers<void>();
      starts.push(gate);
      await gate.promise;
      return {
        async prompt(text) {
          prompts.push(text);
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'prompt_done' });
        },
        abort: async () => {}, close() {},
        commands: async () => listed,
        configure: async picks => { configured.push(picks); },
        options: () => ({}),
      };
    },
  };
  const host = new SessionHost(store, store.sessions.get(id)!, adapter, workspace);
  t.after(() => host.close());
  const events: Record<string, unknown>[] = [];
  host.subscribe(event => events.push(event), false);
  const started = async (count: number) => {
    const deadline = Date.now() + 20_000;
    while (starts.length < count) {
      if (Date.now() > deadline) assert.fail(`start ${count} did not begin`);
      await setImmediate();
    }
    return starts[count - 1];
  };
  const until = async (type: string) => {
    const deadline = Date.now() + 20_000;
    while (!events.some(event => event.type === type)) {
      if (Date.now() > deadline) assert.fail(`no ${type}: ${events.map(event => event.type).join(', ')}`);
      await setImmediate();
    }
    return events.find(event => event.type === type)!;
  };
  const busy = (error: unknown) => error instanceof PfError && error.httpStatus === 409;
  return { host, starts, started, prompts, configured, listed, events, until, busy };
}

test('a message sent while the palette\'s start is in progress waits for it; one during a 恢复 start is still refused', { timeout: 10_000 }, async t => {
  const h = await heldStart(t);
  const answer = h.host.commands(() => {});
  const start = await h.started(1);
  h.host.prompt('/skill:polyforge 列出工单');
  await setImmediate();
  assert.deepEqual(h.prompts, []);
  start.resolve();
  assert.deepEqual(await answer, { commands: h.listed });
  await h.until('prompt_done');
  assert.deepEqual(h.prompts, ['/skill:polyforge 列出工单']);
  h.host.close();
  const again = await heldStart(t);
  const resumed = again.host.resume();
  (await again.started(1));
  assert.throws(() => again.host.prompt('hello'), again.busy);
  again.starts[0].resolve();
  await resumed;
});

test('a palette start that fails ends the message waiting for it with prompt_error and prompt_done', { timeout: 10_000 }, async t => {
  const h = await heldStart(t);
  const answer = h.host.commands(() => {});
  const start = await h.started(1);
  h.host.prompt('hello');
  start.reject(new Error('fixture start failed'));
  await assert.rejects(answer, (error: unknown) => error instanceof PfError && error.httpStatus === 502);
  assert.equal((await h.until('prompt_error')).errorMessage, 'Could not start the session runtime.');
  assert.deepEqual(await h.until('prompt_done'), { type: 'prompt_done', aborted: true, interrupted: false });
  assert.deepEqual(h.prompts, []);
  assert.equal(h.host.status().running, false);
  h.host.prompt('again');
  (await h.started(2)).resolve();
  await h.until('agent_start');
  assert.deepEqual(h.prompts, ['again']);
});

test('a stop while the palette\'s start is in progress ends the waiting message unsent', { timeout: 10_000 }, async t => {
  const h = await heldStart(t);
  const answer = h.host.commands(() => {});
  const start = await h.started(1);
  h.host.prompt('hello');
  await h.host.abort();
  start.resolve();
  assert.deepEqual(await answer, { commands: h.listed });
  assert.deepEqual(await h.until('prompt_done'), { type: 'prompt_done', aborted: true });
  assert.deepEqual(h.prompts, []);
  assert.equal(h.host.status().running, false);
});

test('a stop before the waiting prompt is written rejects its submission without a prompt and settles aborted once', { timeout: 10_000 }, async t => {
  const h = await heldStart(t);
  const reservation = h.host.reserve({ text: 'unsent' });
  assert.equal(reservation.outcome, 'accepted');
  if (reservation.outcome !== 'accepted') return;
  const started = reservation.start();
  const gate = await h.started(1);
  await h.host.abort();
  gate.resolve();
  await assert.rejects(started, (error: unknown) => error instanceof PfError && error.httpStatus === 409 &&
    (error.extra?.text ?? '').includes('"accepted":false') && (error.extra?.text ?? '').includes('cancelled-before-write'));
  await setImmediate();
  assert.deepEqual(h.events.filter(event => event.type === 'prompt_done'), [{ type: 'prompt_done', aborted: true }]);
  assert.equal(h.events.some(event => event.type === 'prompt_error'), false);
  assert.deepEqual(h.prompts, []);
  assert.equal(h.host.status().running, false);
});

test('a model change while the palette\'s start is in progress waits for it; a permission change is still refused', { timeout: 10_000 }, async t => {
  const h = await heldStart(t);
  const answer = h.host.commands(() => {});
  const start = await h.started(1);
  let settled = false;
  const changed = h.host.configureHarness({ model: { provider: 'fixture', id: 'pi-fast' } }, () => {}).finally(() => { settled = true; });
  await assert.rejects(h.host.configurePermissions(presets.guard, () => {}), h.busy);
  await setImmediate();
  assert.equal(settled, false);
  start.resolve();
  await answer;
  const options = await changed;
  assert.deepEqual(h.configured, [{ model: { provider: 'fixture', id: 'pi-fast' } }]);
  assert.deepEqual(options.requested, { model: { provider: 'fixture', id: 'pi-fast' } });
});

test('a butler session offers none and starts nothing to say so', { timeout: 10_000 }, async t => {
  const starts: RuntimeInput[] = [];
  let listed = 0;
  const adapter = (): Adapter => ({
    available: async () => true,
    accessCapability: async () => ({ refusal: () => undefined }),
    commands: async () => { listed++; return [{ name: 'review', source: 'command' }]; },
    async start(input) {
      starts.push(input);
      return { prompt: async () => {}, abort: async () => {}, close() {}, access: () => input.access,
        commands: async () => { listed++; return [{ name: 'review', source: 'extension' }]; } };
    },
  });

  const dir = await mkdtemp(join(tmpdir(), 'station-butler-commands-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SessionStore(join(dir, 'state'));
  const butler = store.create('pi', dir, undefined, { kind: 'butler', butler: { cell: 'main', project: 'demo', wi: 'wi_a', generation: 1 } });
  const host = new SessionHost(store, butler, adapter(), dir);
  assert.deepEqual(await host.commands(() => {}), { commands: [], unavailable: '工作流编辑会话和启动智能体会话不提供扩展命令与技能。' });
  assert.equal(listed, 0);
  assert.equal(starts.length, 0);
});

test('a butler and a workflow session offer and take no Effort of Codex that is a session\'s alone', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'station-candidate-efforts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SessionStore(join(dir, 'state'));
  const five = ['low', 'medium', 'high', 'xhigh', 'max'], model = { id: 'astra', name: 'Astra', efforts: [...five, 'ultra', 'persistent'] };
  const adapter: Adapter = { available: async () => true, start: async () => assert.fail('nothing starts'),
    catalog: async () => ({ models: [model], defaultModel: { id: model.id } }) };
  const open = (kind?: SessionKind) => new SessionHost(store, store.create('codex', dir, undefined, kind), adapter, dir);
  const offered = async (host: SessionHost) => (await host.harnessOptions(true, () => {})).catalog!.models[0]!.efforts;
  for (const kind of [{ kind: 'butler' as const, butler: { cell: 'main', project: 'demo', wi: 'wi_a', generation: 1 } }, { kind: 'workflow' as const, workflow: { id: 'wf_0123456789abcdef' } }]) {
    const host = open(kind);
    assert.deepEqual(await offered(host), five, kind.kind);
    for (const effort of ['ultra', 'persistent']) await assert.rejects(host.configureHarness({ effort }, () => {}), { httpStatus: 409 }, `${kind.kind} ${effort}`);
    assert.deepEqual((await host.configureHarness({ effort: 'max' }, () => {})).requested, { effort: 'max' });
  }
  const session = open();
  assert.deepEqual(await offered(session), model.efforts);
  assert.deepEqual((await session.configureHarness({ effort: 'persistent' }, () => {})).requested, { effort: 'persistent' });
});
