import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readConfig } from '@polyforge/settings/host';
import { formatLane } from '@polyforge/workflow/host';
import { writeProjectSettings } from '../../../../test/fixtures/project-settings.ts';
import { eventually } from '../../../../test/fixtures/teardown.ts';
import { recordingHub, udsCall } from '../../../../test/ts/hub.mts';
import type { Connection } from '@polyforge/execution';
import { createEngine, parseEngineArgs } from '../../src/engine/index.ts';
import { production } from '../../src/production.ts';
import { headless } from './headless.ts';
import { letGo } from './let-go.ts';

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

test("a project's broken settings file refuses that project's tickets alone and names the file; the repaired one is used again", async t => {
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
    `项目设置不合法：Invalid project settings: settings.models (allowed: memory_policy, default_workflow, workflows)（${file}）` };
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
  assert.equal(c.projects.rows.get('a'), driver);
  assert.deepEqual(await c.settings('a', ['demo']), { workflows: { demo: { agent: { models: ['pi:next'] } } } });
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

for (const how of ['disabled', 'removed'] as const) test(`a parked ticket goes on after its project moves to another workspace: the old one is ${how}`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'moved-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, 'config.toml'), socket = join(root, 's'), wi = 'wi_first';
  const a = join(root, 'a'), b = join(root, 'b'), factory = join(root, 'lanes'), remote = join(root, 'remote');
  for (const dir of [a, b, join(factory, 'demo')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(factory, 'demo', 'LANE.md'), formatLane({ format: 1, lane: 'demo', summary: 'fixture', acceptance: 'none',
    steps: [{ id: 'work', run: 'session', brief: 'work.md' }] }, 'body'));
  writeFileSync(join(factory, 'demo', 'work.md'), 'step');
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', join(remote, `${wi}.git`)]);
  let lane_pin: unknown;
  const hub = await recordingHub(t, ({ uri, body }) => {
    if (uri.endsWith('/claim')) lane_pin = JSON.parse(body.toString()).lane_pin;
    const item = { id: wi, seq: 1, slug: 'demo#1', status: 'ready', project: 'demo', bundle_name: 'demo', goal: 'test', lane_pin };
    return { status: 200, body: JSON.stringify(!uri.includes(wi) ? { items: [], machines: [] }
      : uri.endsWith('/claim') ? { claim: { repos: [] }, work_item: item }
      : uri.endsWith('/session-verify') ? { matches: true, status: 'running' } : item) };
  });
  const bound = 'project.demo.hub = "default"\n';
  const write = (workspaces: string) => writeFileSync(config, `[hub.default]\nserver = "${hub.url}"\napi_key = "fixture"\n${workspaces}`, { mode: 0o600 });
  write(`[workspace."${a}"]\nname = "a"\n${bound}[workspace."${b}"]\nname = "b"\n`);
  const launch = parseEngineArgs(['--config', config, '--workflows-dir', factory, '--data-dir', join(root, 'data'), '--socket', socket,
    '--machine-id', 'here', '--git-remote-base', remote, '--heartbeat-every', '0', '--pi-bin', '/nonexistent/pi']);
  const station = production(readConfig({ PF_STATION_STATE: join(root, 'state'), PF_STATION_PASSWORD: 'fixture',
    PF_STATION_ORIGIN: 'https://host.test', PF_STATION_WORKSPACE: a }), launch,
    { env: { HOME: root, PATH: process.env.PATH }, home: root, cwd: root, log() {} });
  await station.start();
  try {
    const c = station.services.hub('default') as Connection, user = { kind: 'user' } as const;
    const { step, round } = await c.tools.call(user, '/run/start', { wi }) as { step: string; round: number };
    await c.tools.call(user, '/run/decide', { wi, action: 'park', why: 'engine: disk full', question: 'Is there room?', expect: { step, round } });
    await letGo(c, wi);
    write(`${how === 'disabled' ? `[workspace."${a}"]\nname = "a"\ndisabled = true\n` : ''}[workspace."${b}"]\nname = "b"\n${bound}`);
    assert.equal((await udsCall(socket, 'POST', '/config/reload', { 'content-type': 'application/json' }, '{}')).status, 200);
    await station.services.reconcile();
    await c.answerWaiting(wi, 'yes');
    await eventually(() => {
      const { status, awaiting } = c.guard.get(wi);
      assert.deepEqual([status, awaiting], ['active', 'butler']);
    });
    assert.equal(c.projects.rows.get('demo')?.pair.workspace, b);
    assert.equal(readlinkSync(join(c.root, wi)), join(a, 'capsules/demo-1'));
  } finally { await station.close(); }
});
