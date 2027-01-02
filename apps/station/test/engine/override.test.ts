import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { socket } from '@polyforge/contract';
import type { RouteRequest } from '@polyforge/contract/host';
import { createBus, topics } from '@polyforge/events';
import { Guard, Slots, snapshot } from '@polyforge/execution';
import { overrideView } from '@polyforge/workspace';
import { executionRoutes } from '../../src/engine/routes.ts';

const route = executionRoutes.find(r => r.method === 'POST' && r.path === socket.postJobsOverrides.path)!;
const steps = [{ id: 'build', run: 'session' }, { id: 'sync', run: 'tool:sync', brief: 'sync.md' }];
function fixture(
  harnessRoot = '',
  status = 'active',
  pushed = true,
  headerSteps = steps,
  initialSettings: Record<string, unknown> = {},
) {
  const bus = createBus();
  const hub = 'alpha', wi = 'one';
  const run = { wi, status, seq: 4, lane: { project: 'p', header: { steps: headerSteps } }, step: '', settings: structuredClone(initialSettings) };
  const topic = topics.run(hub, wi);
  const guard = {
    list: () => [run], ledger: () => [{ change: { kind: 'step.started', step: 'build' } }],
    async settings(_: string, update: (state: typeof run) => { settings: Record<string, unknown>; result: unknown }) {
      const { settings, result } = update(run);
      run.settings = settings;
      bus.publish(topic, 'run.settings', { wi, seq: ++run.seq });
      await new Promise(resolve => setImmediate(resolve));
      bus.publish(topic, 'published', { wi, seq: run.seq - 1 });
      bus.publish(topics.run('other', wi), 'published', { wi, seq: run.seq });
      bus.publish(topic, pushed ? 'published' : 'push_failed', { wi, seq: run.seq });
      return result;
    },
  };
  const handle = route.handler({ services: { bus }, connection: () => ({ hub, guard, manual: { list: () => [] } }) } as never);
  const post = async (body: object) => {
    const res = await handle({ params: { wi }, rawQuery: '', identity: { kind: 'user' },
      hub: { profile: hub, cfg: { harnessRoot } }, body: Buffer.from(JSON.stringify(body)) } as unknown as RouteRequest);
    return JSON.parse(Buffer.from(res.body).toString());
  };
  return Object.assign(post, { view: () => overrideView(run) });
}

test('watch shows only skipped sessions left undispatched by a completed run', async t => {
  const root = await mkdtemp(join(tmpdir(), 'watch-'));
  const guard = new Guard({ root, slots: new Slots({ job: 1, task: 1, heavy: 1 }), hub: 'local', bus: createBus(), stepTimeoutMs: 0,
    stop: async () => {}, pendingwrites: { enqueue: async () => {} } });
  t.after(async () => { await guard.close(); await rm(root, { recursive: true, force: true }); });
  const header = { lane: 'lane', steps: [...steps, { id: 'tail', run: 'session' }, { id: 'other', run: 'session' }] };
  for (const action of ['done', 'fail'] as const) {
    const wi = `ticket-${action}`;
    const skip = { skip: true };
    await guard.open(wi, { project: 'test', header }, { step: { build: skip, sync: skip, tail: skip } });
    await guard.apply(wi, { kind: 'step.started', step: 'build', session: 'worker' });
    assert.equal(snapshot(guard, wi).execution?.steps?.tail, undefined);
    await guard.apply(wi, { kind: 'step.handed_off', session: 'worker' });
    await guard.apply(wi, { kind: 'decision', action, why: 'finished' }, guard.get(wi));
    const view = snapshot(guard, wi, guard.get(wi).seq).execution!;
    assert.equal(view.steps?.build.status, action);
    assert.equal(view.steps?.tail?.status, action === 'done' ? 'skipped' : undefined);
    assert.equal(view.steps?.other, undefined);
    assert.equal(view.steps?.sync, undefined);
    assert.equal(view.declared_steps?.find(s => s.id === 'sync')?.skippable, false);
  }
});

test('only publication of this ticket settings revision counts', async () => {
  const request = { step: 'build', models: ['claude:opus'] };
  assert.equal((await fixture()(request)).published, true);
  assert.equal((await fixture('', 'active', false)(request)).published, false);
});

test('a closed run names its outcome and a sync session cannot be switched off or back on', async () => {
  for (const status of ['done', 'fail']) {
    await assert.rejects(fixture('', status)({ step: 'build', clear_models: true }), { code: 'DAEMON-409', detail: new RegExp(status) });
  }
  for (const skip of [true, false]) {
    await assert.rejects(fixture()({ step: 'sync', skip }), { code: 'DAEMON-409', detail: /waive/ });
    await assert.rejects(fixture()({ step: 'build', skip }), { code: 'DAEMON-409', detail: /started/ });
  }
});

const refusalFor = (model: string) =>
  `这一步没开联网，Antigravity 关不掉联网搜索，不能用 ${model}。在工作流里给这一步写 access: {network: open}，或换模型。`;

const matchesRefusal = (model: string) => (error: { code?: string; detail?: string }) =>
  error.code === 'DAEMON-400' && error.detail === refusalFor(model) && !/cannot enforce/.test(error.detail ?? '');

async function piCatalogRoot(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'override-models-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'step-agent'));
  await writeFile(join(root, 'step-agent/models.json'), JSON.stringify({
    providers: { a: { models: [{ id: 'x' }, { id: 'y' }] } },
  }));
  return root;
}

test('Antigravity override requires explicit network:open in the step access', async () => {
  await assert.rejects(
    fixture()({ step: 'build', models: ['antigravity:gemini-4-neon-low'] }),
    matchesRefusal('antigravity:gemini-4-neon-low'),
  );
  const open = [{ id: 'build', run: 'session', access: { network: 'open' } }, steps[1]!];
  const { step } = await fixture('', 'active', true, open)({ step: 'build', models: ['antigravity:gemini-4-neon-low'] });
  assert.deepEqual(step.effective, ['antigravity:gemini-4-neon-low']);
});

test('reordering around an existing unusable Antigravity fallback succeeds while promoting it refuses and keeps the chain', async t => {
  const root = await piCatalogRoot(t);
  const initial = ['claude:fable', 'antigravity:gemini-4-neon-low', 'pi:a/x'];
  const post = fixture(root, 'active', true, steps, { step: { build: { models: initial } } });

  await assert.rejects(
    post({ step: 'build', models: ['antigravity:gemini-4-neon-low', 'claude:fable', 'pi:a/x'] }),
    matchesRefusal('antigravity:gemini-4-neon-low'),
  );
  assert.deepEqual(post.view().steps?.find(s => s.id === 'build')?.effective, initial);

  await assert.rejects(
    post({ step: 'build', models: ['antigravity:gemini-4-neon-low', 'pi:a/x'] }),
    matchesRefusal('antigravity:gemini-4-neon-low'),
  );
  assert.deepEqual(post.view().steps?.find(s => s.id === 'build')?.effective, initial);

  const moved = ['pi:a/x', 'claude:fable', 'antigravity:gemini-4-neon-low'];
  const { step } = await post({ step: 'build', models: moved });
  assert.deepEqual(step.effective, moved);
  assert.deepEqual(post.view().steps?.find(s => s.id === 'build')?.effective, moved);

  const removed = ['pi:a/x', 'claude:fable'];
  await post({ step: 'build', models: removed });
  assert.deepEqual(post.view().steps?.find(s => s.id === 'build')?.effective, removed);

  const open = [{ id: 'build', run: 'session', access: { network: 'open' } }, steps[1]!];
  const openPost = fixture(root, 'active', true, open, { step: { build: { models: initial } } });
  const promoted = ['antigravity:gemini-4-neon-low', 'claude:fable', 'pi:a/x'];
  const { step: openStep } = await openPost({ step: 'build', models: promoted });
  assert.deepEqual(openStep.effective, promoted);
  assert.deepEqual(openPost.view().steps?.find(s => s.id === 'build')?.effective, promoted);
});

test('adding or swapping to a new unusable Antigravity model refuses and keeps persisted settings unchanged', async t => {
  const root = await piCatalogRoot(t);
  const withoutAgy = ['claude:fable', 'pi:a/x'];
  const postPlain = fixture(root, 'active', true, steps, { step: { build: { models: withoutAgy } } });
  await assert.rejects(
    postPlain({ step: 'build', models: ['claude:fable', 'pi:a/x', 'antigravity:gemini-4-neon-high'] }),
    matchesRefusal('antigravity:gemini-4-neon-high'),
  );
  assert.deepEqual(postPlain.view().steps?.find(s => s.id === 'build')?.effective, withoutAgy);

  const withAgy = ['claude:fable', 'antigravity:gemini-4-neon-low', 'pi:a/x'];
  const postWithAgy = fixture(root, 'active', true, steps, { step: { build: { models: withAgy } } });
  await assert.rejects(
    postWithAgy({ step: 'build', models: [...withAgy, 'antigravity:gemini-4-neon-high'] }),
    matchesRefusal('antigravity:gemini-4-neon-high'),
  );
  assert.deepEqual(postWithAgy.view().steps?.find(s => s.id === 'build')?.effective, withAgy);

  await assert.rejects(
    postWithAgy({ step: 'build', models: ['claude:fable', 'antigravity:gemini-4-neon-high', 'pi:a/x'] }),
    matchesRefusal('antigravity:gemini-4-neon-high'),
  );
  assert.deepEqual(postWithAgy.view().steps?.find(s => s.id === 'build')?.effective, withAgy);

  const addedUsable = [...withAgy, 'pi:a/y'];
  await postWithAgy({ step: 'build', models: addedUsable });
  assert.deepEqual(postWithAgy.view().steps?.find(s => s.id === 'build')?.effective, addedUsable);

  const open = [{ id: 'build', run: 'session', access: { network: 'open' } }, steps[1]!];
  const postOpen = fixture(root, 'active', true, open, { step: { build: { models: withAgy } } });
  const addedOpen = [...withAgy, 'antigravity:gemini-4-neon-high'];
  await postOpen({ step: 'build', models: addedOpen });
  assert.deepEqual(postOpen.view().steps?.find(s => s.id === 'build')?.effective, addedOpen);
});

test('Pi candidates must all belong to the step agent; effort and Claude do not require catalog entries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'models-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const post = fixture(root);
  const absent = { code: 'DAEMON-400', detail: /models\.json/ };
  await assert.rejects(post({ step: 'build', models: ['pi:a/x'] }), absent);
  await mkdir(join(root, 'step-agent'));
  await writeFile(join(root, 'step-agent/models.json'), JSON.stringify({ providers: {
    a: { models: [{ id: 'x' }, { id: 'y' }] }, b: { models: [{ id: 'x' }] },
  } }));
  for (const model of ['pi:x', 'pi:b/y']) await assert.rejects(post({ step: 'build', models: ['pi:a/x', model] }), absent);
  await assert.rejects(post({ step: 'build', models: ['claude:-bad'] }), { code: 'DAEMON-400' });
  const models = ['pi:a/x:high', 'pi:y', 'claude:opus'];
  const { step } = await post({ step: 'sync', models });
  assert.deepEqual(step.effective, models);
  assert.equal(step.skippable, false);
});
