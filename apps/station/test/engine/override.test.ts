import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { socket } from '@polyforge/contract';
import type { RouteRequest } from '@polyforge/contract/host';
import { createBus, topics } from '@polyforge/events';
import { executionRoutes } from '../../src/engine/routes.ts';

const route = executionRoutes.find(r => r.method === 'POST' && r.path === socket.postJobsOverrides.path)!;
const steps = [{ id: 'build', run: 'session' }, { id: 'sync', run: 'tool:sync', brief: 'sync.md' }];
function fixture(harnessRoot = '', status = 'active', pushed = true) {
  const bus = createBus();
  const hub = 'alpha', wi = 'one';
  const run = { wi, status, seq: 4, lane: { project: 'p', header: { steps } }, step: '', settings: {} };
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
