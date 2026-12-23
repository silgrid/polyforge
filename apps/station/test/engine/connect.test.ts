import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configFile, pendingProjectImportFiles } from '@polyforge/settings';
import { formatLane } from '@polyforge/workflow';
import { recordingHub } from '../../../../test/ts/hub.mts';
import type { Connection } from '@polyforge/execution';
import { createEngine, parseEngineArgs } from '../../src/engine/index.ts';
import { headless } from '../../src/headless.ts';

test('project settings come from AIHub: invalid settings refuse claims, unreachable keeps the row, recovery updates and replaces the generation', async t => {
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
  const state = new Map<string, { settings: unknown; rev: number }>([
    ['a', { settings: { workflows: {
      demo: { step: { sync: { params: { mode: 'strict' } } } },
      other: { step: { sync: { params: { mode: 'other' } } } },
    } }, rev: 1 }],
    ['b', { settings: { memory_policy: { record: ['decision'] } }, rev: 1 }],
  ]);
  let down = false, claims = 0;
  const hub = await recordingHub(t, ({ method, uri, body }) => {
    const projectPath = /^\/api\/v1\/projects\/([^/]+)$/.exec(uri);
    const settingsPath = /^\/api\/v1\/projects\/([^/]+)\/settings$/.exec(uri);
    if (projectPath) {
      if (down) return { status: 503, body: JSON.stringify({ code: 'DAEMON-503', detail: 'unreachable' }) };
      const name = projectPath[1]!, row = state.get(name) ?? { settings: {}, rev: 0 };
      return { status: 200, body: JSON.stringify({ id: name, name, status: 'active', settings: row.settings, settings_rev: row.rev }) };
    }
    if (settingsPath && method === 'PUT') {
      const name = settingsPath[1]!, parsed = JSON.parse(body.toString()) as { settings: unknown; expected_rev: number };
      const row = state.get(name) ?? { settings: {}, rev: 0 };
      if (parsed.expected_rev !== row.rev) return { status: 409, body: JSON.stringify({ code: 'CORE-409', detail: 'stale' }) };
      const next = { settings: parsed.settings, rev: row.rev + 1 }; state.set(name, next);
      return { status: 200, body: JSON.stringify({ id: name, name, status: 'active', settings: next.settings, settings_rev: next.rev }) };
    }
    const id = ['wi_a', 'wi_b'].find(wi => uri.includes(wi));
    const reply = id ? { id, status: 'ready', project: id.slice(3), bundle_name: 'demo', goal: 'test' } : { items: [], machines: [] };
    if (uri.endsWith('/claim')) {
      claims++;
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
  await engine.start();
  const c = services.hub('default') as Connection;
  const unreadable = { code: 'DAEMON-414', detail: '项目设置读不到（AIHub 不可达或设置不合法）' };
  const invalid = { code: 'DAEMON-414', detail:
    '项目设置不合法：Invalid project settings: settings.models (allowed: memory_policy, butler, default_workflow, workflows)' };
  assert.deepEqual(await c.settings('b'), { memory_policy: { record: ['decision'] } });
  const submitted = t.mock.method(services.sources, 'submitted');
  assert.equal((await c.submit('wi_b')).accepted, true);
  const driver = c.projects.rows.get('a');
  assert.ok(driver && c.projects.rows.has('b'));
  state.set('a', { settings: { models: ['pi:next'] }, rev: 2 });
  await c.reconcile();
  assert.equal(c.projects.rows.get('a'), driver);
  await assert.rejects(c.settings('a'), invalid);
  const submittedBefore = submitted.mock.callCount();
  await assert.rejects(c.submit('wi_a'), invalid);
  await assert.rejects(c.claims.claim('wi_a'), invalid);
  assert.equal(submitted.mock.callCount(), submittedBefore);
  assert.equal(claims, 0);
  assert.deepEqual(c.claims.pending(), []);
  assert.equal(existsSync(join(c.root, 'wi_a')), false);
  const claimB = await c.claims.claim('wi_b');
  assert.equal(claimB.project, 'b');
  assert.deepEqual(claimB.settings.models, ['pi:host']);
  assert.equal(claims, 1);
  down = true;
  await c.reconcile();
  assert.equal(c.projects.rows.get('a'), driver);
  await assert.rejects(c.settings('a'), unreadable);
  down = false;
  state.set('a', { settings: { butler: { project: { models: ['pi:next'] } }, workflows: {
    demo: { step: { sync: { params: { mode: 'next' } } } },
    other: { step: { sync: { params: { mode: 'other-next' } } } },
  } }, rev: 3 });
  await c.reconcile();
  assert.notEqual(c.projects.rows.get('a'), driver);
  assert.deepEqual((await c.settings('a')).butler?.project?.models, ['pi:next']);
  assert.deepEqual((await c.claims.claim('wi_a')).settings.step?.sync?.params, { mode: 'next' });
});

test('old config project keys import once and upload by AIHub revision, archiving existing settings and holding a forbidden project pending', async t => {
  const root = mkdtempSync(join(tmpdir(), 'import-'));
  const config = join(root, 'config.toml');
  const ws = join(root, 'ws'), factory = join(root, 'lanes');
  for (const dir of [ws, join(factory, 'demo')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(factory, 'demo', 'LANE.md'), formatLane({ format: 1, lane: 'demo', summary: 'fixture', acceptance: 'none',
    steps: [{ id: 'sync', run: 'tool:sync' }] }, 'body'));
  writeFileSync(config, `[host]
default_models = ["pi:host"]
[hub.default]
server = "http://hub.invalid"
[workspace."${ws}"]
name = "ws"
project.p0.hub = "default"
project.p0.butler.auto_start = true
project.p1.hub = "default"
project.p1.memory_policy.record = ["p1"]
project.p403.hub = "default"
project.p403.memory_policy.record = ["p403"]
`, { mode: 0o600 });
  const state = new Map<string, { settings: unknown; rev: number }>([
    ['p0', { settings: {}, rev: 0 }],
    ['p1', { settings: { default_workflow: 'existing' }, rev: 4 }],
    ['p403', { settings: {}, rev: 0 }],
  ]);
  const puts: { name: string; body: { settings: Record<string, unknown>; expected_rev: number } }[] = [];
  const hub = await recordingHub(t, ({ method, uri, body }) => {
    const projectPath = /^\/api\/v1\/projects\/([^/]+)$/.exec(uri);
    const settingsPath = /^\/api\/v1\/projects\/([^/]+)\/settings$/.exec(uri);
    if (projectPath) {
      const name = projectPath[1]!, row = state.get(name) ?? { settings: {}, rev: 0 };
      return { status: 200, body: JSON.stringify({ id: name, name, status: 'active', settings: row.settings, settings_rev: row.rev }) };
    }
    if (settingsPath && method === 'PUT') {
      const name = settingsPath[1]!, parsed = JSON.parse(body.toString()) as { settings: Record<string, unknown>; expected_rev: number };
      puts.push({ name, body: parsed });
      if (name === 'p403') return { status: 403, body: JSON.stringify({ code: 'AUTH-403', detail: 'not maintainer' }) };
      const row = state.get(name)!;
      if (parsed.expected_rev !== row.rev) return { status: 409, body: JSON.stringify({ code: 'CORE-409', detail: 'stale' }) };
      const next = { settings: parsed.settings, rev: row.rev + 1 }; state.set(name, next);
      return { status: 200, body: JSON.stringify({ id: name, name, status: 'active', settings: next.settings, settings_rev: next.rev }) };
    }
    return { status: 200, body: JSON.stringify({ items: [], machines: [] }) };
  });
  const logs: string[] = [];
  const launch = parseEngineArgs(['--config', config, '--server', hub.url, '--api-key', 'fixture', '--socket', join(root, 's'),
    '--machine-id', 'here', '--data-dir', join(root, 'data'), '--workflows-dir', factory, '--heartbeat-every', '0', '--pi-bin', '/nonexistent/pi']);
  const opts = { cwd: root, home: root, env: { HOME: root, PATH: process.env.PATH }, log: (line: string) => logs.push(line) };
  const services = headless(launch, opts);
  const engine = await createEngine(launch, opts, services);
  t.after(async () => { await engine.shutdown('test'); rmSync(root, { recursive: true, force: true }); });
  await engine.start();
  const c = services.hub('default') as Connection;
  const imports = join(root, 'data', 'imports');
  for (let i = 0; i < 200; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    if (puts.some(row => row.name === 'p0') && puts.some(row => row.name === 'p403') && existsSync(imports) &&
        pendingProjectImportFiles(join(root, 'data')).every(file => file.entries.every(entry => entry.project === 'p403'))) break;
  }
  const stripped = configFile(config).read({ workspace: ws }).value!;
  for (const name of ['p0', 'p1', 'p403']) assert.deepEqual(stripped.project![name], { hub: 'default' });
  assert.deepEqual(puts.map(row => row.name).sort(), ['p0', 'p403']);
  const p0 = puts.find(row => row.name === 'p0')!.body;
  assert.deepEqual(p0, { settings: { butler: { auto_run: true } }, expected_rev: 0 });
  const pending = pendingProjectImportFiles(join(root, 'data'));
  assert.deepEqual(pending.flatMap(file => file.entries.map(entry => entry.project)), ['p403']);
  const archived = readdirSync(imports).filter(name => name.endsWith('.archived.json'));
  assert.equal(archived.length, 1);
  const archivedEntries = JSON.parse(readFileSync(join(imports, archived[0]!), 'utf8')).pending as { project: string; settings: unknown }[];
  assert.deepEqual(archivedEntries.map(entry => entry.project).sort(), ['p0', 'p1']);
  assert.deepEqual(archivedEntries.find(entry => entry.project === 'p0')!.settings, { butler: { auto_start: true } });
  assert.ok(logs.some(line => line.includes('p403') && line.includes('maintainer')));
  await c.reconcile();
  assert.equal(puts.filter(row => row.name === 'p403').length, 1);
  assert.deepEqual((await c.settings('p403')).memory_policy?.record, ['p403']);
  assert.equal((await c.settings('p0')).butler?.auto_run, true);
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
  const viewA = rowA.view(), viewB = rowB.view();
  const refreshA = t.mock.method(rowA.driver, 'refresh');
  const refreshB = t.mock.method(rowB.driver, 'refresh');
  t.mock.timers.tick(60_000);
  await t.waitFor(() => { assert.equal(refreshA.mock.callCount(), 1); assert.equal(refreshB.mock.callCount(), 1); });
  assert.equal(c.projects.rows.get('a'), rowA);
  assert.equal(c.projects.rows.get('b'), rowB);
  assert.deepEqual(rowA.view(), viewA);
  assert.deepEqual(rowB.view(), viewB);
  await engine.shutdown('test');
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(refreshA.mock.callCount(), 1);
  assert.equal(refreshB.mock.callCount(), 1);
});
