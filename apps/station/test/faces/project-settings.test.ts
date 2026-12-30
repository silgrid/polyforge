import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeProjectSettings } from '../../../../test/fixtures/project-settings.ts';
import { projectSettingsPages } from '../../src/faces/project-settings.ts';
import type { StationServices } from '../../src/services.ts';
import { serveRoute } from '../data-routes.ts';
import { signedIn } from './accounts-page.ts';

const origin = 'https://station.test';
const url = '/api/projects/default/demo/settings';

async function fixture(t: Parameters<typeof serveRoute>[0]) {
  const root = mkdtempSync(join(tmpdir(), 'project-settings-page-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, 'config.toml');
  let reconciles = 0;
  const services = {
    hubs: new Map([['default', { async reconcile() { reconciles++; } }]]),
    log: (_line: string) => {},
  } as unknown as StationServices;
  const { raw } = await serveRoute(t, signedIn(projectSettingsPages(services, config, async () => ['develop', 'note'])));
  const put = (settings: unknown, expected_rev: unknown, headers: Record<string, string> = { origin }) =>
    raw(url, { method: 'PUT', headers, body: { settings, expected_rev } });
  return { raw, put, write: (settings: object | string) => writeProjectSettings(config, 'default', 'demo', settings),
    file: join(root, 'projects', 'default', 'demo.json'), reconciles: () => reconciles };
}

test("the project settings route reads and writes this host's file", async t => {
  const f = await fixture(t);
  const none = await f.raw(url);
  assert.equal(none.status, 200);
  assert.deepEqual(none.body, { settings: {}, settings_rev: none.body.settings_rev, file: f.file });
  assert.equal(typeof none.body.settings_rev, 'string');

  const settings = { memory_policy: { record: ['next'] }, workflows: { develop: { agent: { note: '短一点', models: ['pi:next'] } } } };
  const written = await f.put(settings, none.body.settings_rev);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  assert.deepEqual([written.body.settings, written.body.file], [settings, f.file]);
  assert.notEqual(written.body.settings_rev, none.body.settings_rev);
  assert.deepEqual(JSON.parse(readFileSync(f.file, 'utf8')), settings);
  assert.deepEqual((await f.raw(url)).body, written.body);
  assert.equal(f.reconciles(), 1);

  const stale = await f.put({}, none.body.settings_rev);
  assert.equal(stale.status, 409);
  assert.deepEqual(JSON.parse(readFileSync(f.file, 'utf8')), settings);
  assert.equal(f.reconciles(), 1);
  assert.equal((await f.put({}, written.body.settings_rev, {})).status, 403);
  assert.equal((await f.raw('/api/projects/missing/demo/settings')).status, 404);
});

test('the project settings route refuses invalid settings and still reads a file that holds them', async t => {
  const f = await fixture(t);
  const { settings_rev: rev } = (await f.raw(url)).body;
  for (const [key, settings] of [['settings.memory_policy.record', { memory_policy: { record: ['a', 'a'] } }],
    ['settings.models', { models: ['pi:next'] }], ['settings.workflows.develop.agent.access', { workflows: { develop: { agent: { access: 'look' } } } }]] as const) {
    const refused = await f.put(settings, rev);
    assert.equal(refused.status, 400);
    assert.ok(refused.body.error.includes(key), JSON.stringify(refused.body));
  }
  assert.equal((await f.put({}, 2)).status, 400);
  const stored = { models: ['pi:next'] };
  f.write(stored);
  const read = await f.raw(url);
  assert.deepEqual([read.status, read.body.settings, read.body.file], [200, stored, f.file]);
  assert.equal((await f.put({}, read.body.settings_rev)).status, 200);
  f.write('{');
  const broken = await f.raw(url);
  assert.equal(broken.status, 414);
  assert.ok(broken.body.error.includes(f.file), JSON.stringify(broken.body));
  assert.equal(f.reconciles(), 1);
});

test('a file from before the agents of workflows is read as theirs and left as it is; a save drops the old section', async t => {
  const f = await fixture(t), old = { butler: { auto_run: true, file: 'any', ticket: { models: ['pi:old'] } }, workflows: { note: { agent: { models: ['pi:own'] } } } };
  f.write(old);
  const kept = readFileSync(f.file, 'utf8');
  const { settings, settings_rev } = (await f.raw(url)).body, moved = { workflows: { note: { agent: { models: ['pi:own'] } }, develop: { agent: { models: ['pi:old'] } } } };
  assert.deepEqual(settings, moved);
  assert.equal(settings_rev, createHash('sha256').update(kept).digest('hex'));
  assert.equal(readFileSync(f.file, 'utf8'), kept);
  assert.equal((await f.put(old, settings_rev)).status, 200);
  assert.deepEqual(JSON.parse(readFileSync(f.file, 'utf8')), moved);
});
