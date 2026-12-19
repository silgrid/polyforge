import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { socket } from '@polyforge/contract';
import type { RouteRequest } from '@polyforge/contract/host';
import { createBus, topics } from '@polyforge/events';
import { Guard, Slots } from '@polyforge/execution';
import { executionRoutes } from '../../src/engine/routes.ts';
import { snapshot } from '@polyforge/execution';

const route = executionRoutes.find(r => r.method === 'POST' && r.path === socket.postJobsOverrides.path)!;
const steps = [{ id: 'build', run: 'session' }, { id: 'sync', run: 'tool:sync', brief: 'sync.md' }];
function fixture(harnessRoot = '', status = 'active', pushed = true, headerSteps = steps) {
  const bus = createBus();
  const hub = 'alpha', wi = 'one';
  const run = { wi, status, seq: 4, lane: { project: 'p', header: { steps: headerSteps } }, step: '', settings: {} };
  const topic = topics.run(hub, wi);
  const guard = {
    list: () => [run], ledger: () => [{ change: { kind: 'step.started', step: 'build' } }],
    async settings(_: string, update: (state: typeof run) => { result: unknown }) {
      const { result } = update(run);
      bus.publish(topic, 'run.settings', { wi, seq: ++run.seq });
      await new Promise(resolve => setImmediate(resolve));
      bus.publish(topic, 'published', { wi, seq: run.seq - 1 });
      bus.publish(topics.run('other', wi), 'published', { wi, seq: run.seq });
      bus.publish(topic, pushed ? 'published' : 'push_failed', { wi, seq: run.seq });
      return result;
    },
  };
  const handle = route.handler({ services: { bus }, connection: () => ({ hub, guard, manual: { list: () => [] } }) } as never);
  return async (body: object) => {
    const res = await handle({ params: { wi }, rawQuery: '', identity: { kind: 'user' },
      hub: { profile: hub, cfg: { harnessRoot } }, body: Buffer.from(JSON.stringify(body)) } as unknown as RouteRequest);
    return JSON.parse(Buffer.from(res.body).toString());
  };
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

test('Antigravity override requires explicit network:open in the step access', async () => {
  await assert.rejects(fixture()({ step: 'build', models: ['antigravity:gemini-4-neon-low'] }),
    (error: { code?: string; detail?: string }) => error.code === 'DAEMON-400' && /network: off/.test(error.detail ?? ''));
  const open = [{ id: 'build', run: 'session', access: { network: 'open' } }, steps[1]!];
  const { step } = await fixture('', 'active', true, open)({ step: 'build', models: ['antigravity:gemini-4-neon-low'] });
  assert.deepEqual(step.effective, ['antigravity:gemini-4-neon-low']);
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
