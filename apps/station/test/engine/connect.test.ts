import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatLane, initializeWorkspace } from '@polyforge/workflow';
import { recordingHub } from '../../../../test/ts/hub.mts';
import type { Connection } from '@polyforge/execution';
import { createEngine, parseEngineArgs } from '../../src/engine/index.ts';
import { headless } from '../../src/headless.ts';

test('a broken workspace refuses new submissions without staging and can be repaired while serving', async t => {
  const root = mkdtempSync(join(tmpdir(), 'admission-'));
  const config = join(root, 'config.toml');
  const bad = join(root, 'a'), good = join(root, 'b'), corrupt = join(root, 'c'), factory = join(root, 'lanes');
  const disabled = join(root, 'disabled');
  for (const dir of [bad, good, corrupt, disabled, join(factory, 'demo')]) mkdirSync(dir, { recursive: true });
  mkdirSync(join(corrupt, '.polyforge/workflows/_installed'), { recursive: true });
  writeFileSync(join(corrupt, '.polyforge/workflows/_installed/manifest.json'), '{broken');
  writeFileSync(join(factory, 'demo', 'LANE.md'), formatLane({ format: 1, lane: 'demo', summary: 'fixture', acceptance: 'none',
    steps: [{ id: 'sync', run: 'tool:sync' }] }, 'body'));
  function configure(model: string) {
    writeFileSync(config, `[host]
default_models = ["pi:host"]
[hub.default]
server = "${hub.url}"
[workspace."${bad}"]
name = "a"
project.a.hub = "default"
project.a.models = ["${model}"]
project.a.step.sync.params = { mode = "strict" }
[workspace."${good}"]
name = "b"
project.b.hub = "default"
project.b.task.models = ["pi:task"]
[workspace."${corrupt}"]
name = "c"
project.c.hub = "default"
[workspace."${disabled}"]
name = "d"
disabled = true
project.d.hub = "default"
`, { mode: 0o600 });
  }
  let claims = 0;
  const hub = await recordingHub(t, ({ uri, body }) => {
    const id = ['wi_a', 'wi_b', 'wi_c'].find(wi => uri.includes(wi));
    const reply = id ? { id, status: 'ready', project: id.slice(3), bundle_name: 'demo', goal: 'test' } : { items: [], machines: [] };
    if (uri.endsWith('/claim')) {
      claims++;
      const work_item = { ...reply, lane_pin: JSON.parse(body.toString()).lane_pin };
      return { status: 200, body: JSON.stringify({ claim: { repos: [] }, work_item }) };
    }
    return { status: 200, body: JSON.stringify(reply) };
  });
  configure('pi:initial');
  const launch = parseEngineArgs(['--config', config, '--server', hub.url, '--api-key', 'fixture', '--socket', join(root, 's'),
    '--machine-id', 'here', '--data-dir', join(root, 'data'), '--workflows-dir', factory, '--heartbeat-every', '0', '--pi-bin', '/nonexistent/pi']);
  const opts = { cwd: root, home: root, env: { HOME: root, PATH: process.env.PATH }, log() {} };
  const services = headless(launch, opts);
  const engine = await createEngine(launch, opts, services);
  t.after(async () => { await engine.shutdown('test'); rmSync(root, { recursive: true, force: true }); });
  configure('invalid:candidate');
  await engine.start();
  const c = services.hub('default') as Connection;
  const submitted = t.mock.method(services.sources, 'submitted');
  const refusal = { code: 'DAEMON-414', detail: /config\.toml/ };
  async function reload(model: string) {
    configure(model);
    const res = await engine.router.dispatch({ method: 'POST', path: '/config/reload', body: null }, { kind: 'user', profile: 'default' });
    assert.equal(res.status, 200);
  }
  await assert.rejects(c.submit('wi_a', ['pi:manual']), refusal);
  await assert.rejects(c.claims.claim('wi_a'), refusal);
  assert.equal(submitted.mock.callCount(), 0);
  assert.equal(claims, 0);
  assert.deepEqual(c.claims.pending(), []);
  assert.equal(existsSync(join(c.root, 'wi_a')), false);
  assert.ok(c.projects.rows.has('b'));
  assert.equal((await c.submit('wi_b')).accepted, true);
  const b = await c.claims.claim('wi_b');
  assert.equal(b.project, 'b');
  assert.deepEqual(b.settings.models, ['pi:host']);
  assert.deepEqual((await c.settings('b')).task?.models, ['pi:task']);
  assert.equal(c.analysis.ports.laneOf('c', 'demo'), null);
  assert.equal(existsSync(join(disabled, '.polyforge')), false);
  assert.equal(c.analysis.ports.laneOf('d', 'demo'), null);
  rmSync(join(corrupt, '.polyforge'), { recursive: true, force: true });
  await initializeWorkspace(factory, corrupt);
  await c.reconcile();
  assert.equal(c.analysis.ports.laneOf('c', 'demo')?.lane, 'demo');
  assert.equal((await c.submit('wi_c')).accepted, true);
  assert.equal((await c.claims.claim('wi_c')).project, 'c');
  await reload('pi:fixed');
  assert.equal((await c.submit('wi_a')).accepted, true);
  assert.deepEqual((await c.claims.claim('wi_a')).settings.models, ['pi:fixed']);
  const driver = c.projects.rows.get('a');
  assert.ok(driver);
  configure('invalid:candidate');
  await c.reconcile();
  await assert.rejects(c.settings('a'), refusal);
  assert.equal(c.projects.rows.get('a'), driver);
  assert.deepEqual((await c.claims.claim('wi_a')).settings.models, ['pi:fixed']);
  await reload('pi:next');
  assert.deepEqual((await c.settings('a')).models, ['pi:next']);
  assert.deepEqual((await c.claims.claim('wi_a')).settings.models, ['pi:fixed']);
  assert.equal(submitted.mock.callCount(), 3);
});

test('periodic alignment reads every mapped project and keeps drivers when AIHub is unreachable', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const root = mkdtempSync(join(tmpdir(), 'alignment-'));
  const config = join(root, 'config.toml');
  const a = join(root, 'a'), b = join(root, 'b'), factory = join(root, 'lanes');
  for (const dir of [a, b, join(factory, 'demo')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(factory, 'demo', 'LANE.md'), formatLane({ format: 1, lane: 'demo', summary: 'fixture', acceptance: 'none',
    steps: [{ id: 'sync', run: 'tool:sync' }] }, 'body'));
  let unavailable = false;
  const hub = await recordingHub(t, ({ method, uri }) => {
    if (method === 'GET' && unavailable && /^\/api\/v1\/projects\/[ab]$/.test(uri)) {
      return { status: 503, body: JSON.stringify({ code: 'HTTP-503', detail: 'unavailable' }) };
    }
    return { status: 200, body: JSON.stringify({ items: [], machines: [] }) };
  });
  writeFileSync(config, `[host]
default_models = ["pi:host"]
[hub.default]
server = "${hub.url}"
[workspace."${a}"]
name = "a"
project.a.hub = "default"
project.a.models = ["pi:a"]
[workspace."${b}"]
name = "b"
project.b.hub = "default"
project.b.models = ["pi:b"]
`, { mode: 0o600 });
  const launch = parseEngineArgs(['--config', config, '--server', hub.url, '--api-key', 'fixture', '--socket', join(root, 's'),
    '--machine-id', 'here', '--data-dir', join(root, 'data'), '--workflows-dir', factory, '--heartbeat-every', '0', '--pi-bin', '/nonexistent/pi']);
  const logs: string[] = [];
  const opts = { cwd: root, home: root, env: { HOME: root, PATH: process.env.PATH }, log(line: string) { logs.push(line); } };
  const services = headless(launch, opts);
  const engine = await createEngine(launch, opts, services);
  t.after(async () => { await engine.shutdown('test'); rmSync(root, { recursive: true, force: true }); });
  await engine.start();
  const c = services.hub('default') as Connection;
  const rowA = c.projects.rows.get('a'), rowB = c.projects.rows.get('b');
  assert.ok(rowA && rowB);
  const viewA = rowA.view(), viewB = rowB.view();
  const reads = () => hub.seen.filter(r => r.method === 'GET' && /^\/api\/v1\/projects\/[ab]$/.test(r.uri))
    .map(r => r.uri).sort();
  hub.seen.length = 0;
  t.mock.timers.tick(60_000);
  await c.reconcile();
  assert.deepEqual(reads(), ['/api/v1/projects/a', '/api/v1/projects/b']);
  assert.equal(c.projects.rows.get('a'), rowA);
  assert.equal(c.projects.rows.get('b'), rowB);
  unavailable = true;
  hub.seen.length = 0;
  t.mock.timers.tick(60_000);
  await c.reconcile();
  assert.deepEqual(reads(), ['/api/v1/projects/a', '/api/v1/projects/b']);
  assert.ok(logs.some(line => line.includes('default/a:') && line.includes('HTTP-503')));
  assert.equal(c.projects.rows.get('a'), rowA);
  assert.equal(c.projects.rows.get('b'), rowB);
  assert.deepEqual(rowA.view(), viewA);
  assert.deepEqual(rowB.view(), viewB);
  await engine.shutdown('test');
  hub.seen.length = 0;
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads(), []);
});
