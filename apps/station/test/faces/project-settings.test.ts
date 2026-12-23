import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AihubClient } from '@polyforge/hub';
import { PfError } from '@polyforge/kernel';
import { projectSettingsPages } from '../../src/faces/project-settings.ts';
import type { StationServices } from '../../src/services.ts';
import { serveRoute } from '../data-routes.ts';
import { signedIn } from './accounts-page.ts';

const origin = 'https://station.test';

async function fixture(t: Parameters<typeof serveRoute>[0], options: { stale?: boolean } = {}) {
  const seen: unknown[] = [];
  let reconciles = 0;
  const client = {
    async getProjectSettings(project: string) {
      seen.push(['GET', project]);
      return { settings: { memory_policy: { record: ['a'] } }, settings_rev: 2 };
    },
    async putProjectSettings(project: string, req: { settings: unknown; expected_rev: number }) {
      seen.push(['PUT', project, req]);
      if (options.stale) throw new PfError('CORE-409', 'stale settings_rev');
      return { settings: req.settings, settings_rev: req.expected_rev + 1 };
    },
  } as unknown as AihubClient;
  const services = {
    hubs: new Map([['default', { client, async reconcile() { reconciles++; } }]]),
    log: (_line: string) => {},
  } as unknown as StationServices;
  return { served: await serveRoute(t, signedIn(projectSettingsPages(services))), seen, reconciles: () => reconciles };
}

test('project settings route reads, validates, forwards with expected_rev and reconciles the Cell', async t => {
  const f = await fixture(t);
  const read = await f.served.raw('/api/projects/default/demo/settings');
  assert.equal(read.status, 200);
  assert.deepEqual(read.body, { settings: { memory_policy: { record: ['a'] } }, settings_rev: 2 });
  assert.deepEqual(f.seen, [['GET', 'demo']]);

  const written = await f.served.raw('/api/projects/default/demo/settings', { method: 'PUT',
    headers: { origin }, body: { settings: { memory_policy: { record: ['next'] }, butler: { auto_run: true } }, expected_rev: 2 } });
  assert.equal(written.status, 200);
  assert.deepEqual(written.body, { settings: { memory_policy: { record: ['next'] }, butler: { auto_run: true } }, settings_rev: 3 });
  assert.deepEqual(f.seen.slice(1), [['PUT', 'demo', { settings: { memory_policy: { record: ['next'] }, butler: { auto_run: true } }, expected_rev: 2 }]]);
  assert.equal(f.reconciles(), 1);

  assert.equal((await f.served.raw('/api/projects/default/demo/settings', { method: 'PUT',
    body: { settings: {}, expected_rev: 2 } })).status, 403);
  assert.equal((await f.served.raw('/api/projects/missing/demo/settings')).status, 404);
});

test('project settings route rejects invalid settings locally and passes AIHub conflicts through', async t => {
  const invalid = await fixture(t);
  const bad = await invalid.served.raw('/api/projects/default/demo/settings', { method: 'PUT',
    headers: { origin }, body: { settings: { memory_policy: { record: ['a', 'a'] } }, expected_rev: 2 } });
  assert.equal(bad.status, 400);
  for (const [key, settings] of [['settings.models', { models: ['pi:next'] }], ['settings.task', { task: { models: ['pi:next'] } }]] as const) {
    const removed = await invalid.served.raw('/api/projects/default/demo/settings', { method: 'PUT',
      headers: { origin }, body: { settings, expected_rev: 2 } });
    assert.equal(removed.status, 400);
    assert.ok((removed.body as { error?: string }).error?.includes(key), JSON.stringify(removed.body));
  }
  const legacy = await invalid.served.raw('/api/projects/default/demo/settings', { method: 'PUT',
    headers: { origin }, body: { settings: { butler: { auto_start: true } }, expected_rev: 2 } });
  assert.equal(legacy.status, 400);
  assert.deepEqual(invalid.seen, []);
  const stale = await fixture(t, { stale: true });
  const conflict = await stale.served.raw('/api/projects/default/demo/settings', { method: 'PUT',
    headers: { origin }, body: { settings: { memory_policy: { record: ['next'] } }, expected_rev: 2 } });
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.body, { error: 'stale settings_rev' });
  assert.equal(stale.reconciles(), 0);
});
