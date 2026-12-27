import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { formatLane } from '@polyforge/workflow';
import { writeProjectSettings } from '../../../../test/fixtures/project-settings.ts';
import { recordingHub } from '../../../../test/ts/hub.mts';
import type { Connection } from '@polyforge/execution';
import { createEngine, parseEngineArgs } from '../../src/engine/index.ts';
import { headless } from '../../src/headless.ts';

/** An engine of project a in workspace a and project b in workspace b; AIHub's own copy of every project's settings differs from what this host may use. */
async function twoProjects(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'admission-'));
  const config = join(root, 'config.toml');
  const a = join(root, 'a'), b = join(root, 'b'), factory = join(root, 'lanes');
  for (const dir of [a, b, join(factory, 'demo')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(factory, 'demo', 'LANE.md'), formatLane({ format: 1, lane: 'demo', summary: 'fixture', acceptance: 'none',
    steps: [{ id: 'sync', run: 'tool:sync' }] }, 'body'));
  writeFileSync(config, `[host]
default_models = ["pi:host"]
[hub.default]
server = "http://hub.invalid"
[workspace."${a}"]
name = "a"
project.a.hub = "default"
[workspace."${b}"]
name = "b"
project.b.hub = "default"
`, { mode: 0o600 });
  const seen = { claims: 0, settings: [] as string[] };
  const stored = { models: ['pi:aihub'], workflows: { demo: { step: { sync: { models: ['pi:aihub'], by: 'human' } } } } };
  const hub = await recordingHub(t, ({ method, uri, body }) => {
    const project = /^\/api\/v1\/projects\/([^/]+)(\/settings)?$/.exec(uri)?.[1];
    if (project) {
      seen.settings.push(`${method} ${uri}`);
      return { status: 200, body: JSON.stringify({ id: project, name: project, status: 'active', settings: stored, settings_rev: 3 }) };
    }
    const id = /wi_[ab]\d?/.exec(uri)?.[0];
    const reply = id ? { id, status: 'ready', project: id[3], bundle_name: 'demo', goal: 'test' } : { items: [], machines: [] };
    if (uri.endsWith('/claim')) {
      seen.claims++;
      return { status: 200, body: JSON.stringify({ claim: { repos: [] }, work_item: { ...reply, lane_pin: JSON.parse(body.toString()).lane_pin } }) };
    }
    return { status: 200, body: JSON.stringify(reply) };
  });
  const launch = parseEngineArgs(['--config', config, '--server', hub.url, '--api-key', 'fixture', '--socket', join(root, 's'),
    '--machine-id', 'here', '--data-dir', join(root, 'data'), '--workflows-dir', factory, '--heartbeat-every', '0', '--pi-bin', '/nonexistent/pi']);
  const opts = { cwd: root, home: root, env: { HOME: root, PATH: process.env.PATH }, log() {} };
  const services = headless(launch, opts);
  const engine = await createEngine(launch, opts, services);
  t.after(async () => { await engine.shutdown('test'); rmSync(root, { recursive: true, force: true }); });
  const write = (project: string, settings: object | string) => writeProjectSettings(config, 'default', project, settings);
  return { engine, services, seen, write, connection: () => services.hub('default') as Connection };
}

test("a claim takes this host's settings whatever AIHub stores", async t => {
  const { engine, connection, seen, write } = await twoProjects(t);
  await engine.start();
  const c = connection();
  assert.deepEqual([await c.settings('a'), (await c.claims.claim('wi_a1')).settings], [{}, { models: ['pi:host'] }]);
  const params = (mode: string) => ({ workflows: { demo: { step: { sync: { params: { mode } } } }, other: { step: { sync: { params: { mode: 'other' } } } } } });
  write('a', params('strict'));
  assert.deepEqual((await c.claims.claim('wi_a2')).settings.step, { sync: { params: { mode: 'strict' } } });
  write('a', params('next'));
  assert.deepEqual((await c.claims.claim('wi_a3')).settings.step, { sync: { params: { mode: 'next' } } });
  assert.deepEqual((await c.claims.claim('wi_a2')).settings.step, { sync: { params: { mode: 'strict' } } }, 'a held ticket keeps its own');
  await c.reconcile();
  assert.deepEqual(seen.settings, []);
});

test("a project's broken settings file refuses that project's tickets alone and names the file; the repaired one replaces its program", async t => {
  const { engine, services, connection, seen, write } = await twoProjects(t);
  write('b', { memory_policy: { record: ['decision'] } });
  await engine.start();
  const c = connection();
  assert.deepEqual(await c.settings('b'), { memory_policy: { record: ['decision'] } });
  const submitted = t.mock.method(services.sources, 'submitted');
  assert.equal((await c.submit('wi_b')).accepted, true);
  const driver = c.projects.rows.get('a');
  assert.ok(driver && c.projects.rows.has('b'));
  const file = write('a', { models: ['pi:next'] });
  await c.reconcile();
  assert.equal(c.projects.rows.get('a'), driver);
  const invalid = { code: 'DAEMON-414', detail:
    `项目设置不合法：Invalid project settings: settings.models (allowed: memory_policy, butler, default_workflow, workflows)（${file}）` };
  await assert.rejects(c.settings('a'), invalid);
  const submittedBefore = submitted.mock.callCount();
  await assert.rejects(c.submit('wi_a'), invalid);
  await assert.rejects(c.claims.claim('wi_a'), invalid);
  assert.equal(submitted.mock.callCount(), submittedBefore);
  assert.equal(seen.claims, 0);
  assert.deepEqual(c.claims.pending(), []);
  assert.equal(existsSync(join(c.root, 'wi_a')), false);
  const claimB = await c.claims.claim('wi_b');
  assert.equal(claimB.project, 'b');
  assert.deepEqual(claimB.settings.models, ['pi:host']);
  assert.equal(seen.claims, 1);
  write('a', '{"butler":');
  await c.reconcile();
  assert.equal(c.projects.rows.get('a'), driver);
  await assert.rejects(c.settings('a'), (error: { code?: string; detail?: string }) => error.code === 'DAEMON-414' && error.detail!.includes(file));
  write('a', { butler: { ticket: { models: ['pi:next'] } } });
  await c.reconcile();
  assert.notEqual(c.projects.rows.get('a'), driver);
  assert.deepEqual((await c.settings('a')).butler?.ticket?.models, ['pi:next']);
  assert.equal((await c.claims.claim('wi_a')).project, 'a');
});

test('periodic alignment reconciles on the 60s tick and keeps unchanged rows', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const root = mkdtempSync(join(tmpdir(), 'alignment-'));
  const config = join(root, 'config.toml');
  const a = join(root, 'a'), b = join(root, 'b'), factory = join(root, 'lanes');
  for (const dir of [a, b, join(factory, 'demo')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(factory, 'demo', 'LANE.md'), formatLane({ format: 1, lane: 'demo', summary: 'fixture', acceptance: 'none',
    steps: [{ id: 'sync', run: 'tool:sync' }] }, 'body'));
  const hub = await recordingHub(t, () => ({ status: 200, body: JSON.stringify({ items: [], machines: [] }) }));
  writeFileSync(config, `[host]
default_models = ["pi:host"]
[hub.default]
server = "${hub.url}"
[workspace."${a}"]
name = "a"
project.a.hub = "default"
[workspace."${b}"]
name = "b"
project.b.hub = "default"
`, { mode: 0o600 });
  const launch = parseEngineArgs(['--config', config, '--server', hub.url, '--api-key', 'fixture', '--socket', join(root, 's'),
    '--machine-id', 'here', '--data-dir', join(root, 'data'), '--workflows-dir', factory, '--heartbeat-every', '0', '--pi-bin', '/nonexistent/pi']);
  const opts = { cwd: root, home: root, env: { HOME: root, PATH: process.env.PATH }, log() {} };
  const services = headless(launch, opts);
  const engine = await createEngine(launch, opts, services);
  t.after(async () => { await engine.shutdown('test'); rmSync(root, { recursive: true, force: true }); });
  await engine.start();
  const c = services.hub('default') as Connection;
  const rowA = c.projects.rows.get('a'), rowB = c.projects.rows.get('b');
  assert.ok(rowA && rowB);
  const refreshA = t.mock.method(rowA.driver, 'refresh');
  const refreshB = t.mock.method(rowB.driver, 'refresh');
  t.mock.timers.tick(60_000);
  await t.waitFor(() => { assert.equal(refreshA.mock.callCount(), 1); assert.equal(refreshB.mock.callCount(), 1); }, { timeout: 20_000 });
  assert.equal(c.projects.rows.get('a'), rowA);
  assert.equal(c.projects.rows.get('b'), rowB);
  await engine.shutdown('test');
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(refreshA.mock.callCount(), 1);
  assert.equal(refreshB.mock.callCount(), 1);
});
