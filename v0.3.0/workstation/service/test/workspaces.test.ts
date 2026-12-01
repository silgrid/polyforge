// carries: v0.3.0/workstation/service/workspaces.ts v0.3.0/workstation/service/pf-run.ts v0.3.0/workstation/service/workspace-index.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { HttpError, json } from '../http.ts';
import { createWorkspaces } from '../workspaces.ts';

type Call = { argv: string[]; cwd: string; stdin: string };
type Reply = { status: number; body: Record<string, any> };

async function fixture(t: TestContext, world: Record<string, unknown> = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pf-workspaces-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'workspace');
  const state = join(base, 'state');
  const tools = join(base, 'tools');
  const outside = join(base, 'outside');
  for (const dir of [root, state, tools, outside]) await mkdir(dir, { mode: 0o700 });
  const bin = join(tools, 'pf');
  await copyFile(new URL('./fixtures/pf-workspaces.mjs', import.meta.url), bin);
  await chmod(bin, 0o700);
  const stateFile = join(tools, 'pf-state.json');
  const callsFile = join(tools, 'calls.jsonl');
  await writeFile(stateFile, JSON.stringify(world));
  const clock = { now: Date.parse('2026-11-30T10:00:00Z') };
  const servers: ReturnType<typeof createServer>[] = [];
  t.after(() => { for (const server of servers) server.close(); });

  async function start() {
    const service = createWorkspaces({ pf: bin, root, state, now: () => clock.now });
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://station.test');
      service.handle(req, res, url, { token: 'fixture-token', verify: () => {} })
        .then(done => { if (!done) json(res, 404, { error: 'Not found.' }); })
        .catch(error => error instanceof HttpError ? json(res, error.status, { error: error.message, ...error.extra })
          : json(res, 500, { error: String(error) }));
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    async function call(method: string, path: string, body?: unknown): Promise<Reply> {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() };
    }
    return { service, call };
  }

  const world_ = async (change: (value: Record<string, any>) => void) => {
    const value = JSON.parse(await readFile(stateFile, 'utf8'));
    change(value);
    await writeFile(stateFile, JSON.stringify(value));
  };
  const calls = async (): Promise<Call[]> => existsSync(callsFile)
    ? (await readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const resetCalls = () => writeFile(callsFile, '');
  const registry = async () => JSON.parse(await readFile(join(state, 'workspaces.json'), 'utf8'));
  return { base, root, state, outside, clock, start, world: world_, calls, resetCalls, registry };
}

const q = encodeURIComponent;
/** Makes a folder and registers it, as the add dialog does (its folder first, then POST /api/workspaces). */
async function addNew(call: (method: string, path: string, body?: unknown) => Promise<Reply>, path: string) {
  await mkdir(path);
  return call('POST', '/api/workspaces', { path });
}

test('a folder made by the directories route registers 0600 and runs the unmapped first init in that folder', async t => {
  const f = await fixture(t);
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  assert.equal((await call('POST', '/api/workspaces/directories', { path })).status, 200);
  const reply = await call('POST', '/api/workspaces', { path });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body, {
    workspace: { path, name: 'proj', bindings: [] },
    init: [{ ok: true, profile: null, notesFile: 'AGENTS.md', memoryPolicy: 'unmapped' }],
  });
  assert.equal((await stat(path)).mode & 0o777, 0o750);
  assert.equal((await stat(join(f.state, 'workspaces.json'))).mode & 0o777, 0o600);
  assert.deepEqual(await f.registry(), { version: 1, workspaces: [{ path, name: 'proj', addedAt: '2026-11-30T10:00:00.000Z' }] });
  const log = await f.calls();
  assert.deepEqual(log.map(row => row.argv), [
    ['--json', 'cell', 'list'],
    ['--profile', 'default', '--json', 'config', 'list'],
    ['--json', 'init', path],
  ]);
  assert.equal(log[2].cwd, path);
});

test('registering a directory pf already maps initializes it once per mapping Cell, with an explicit --profile', async t => {
  const f = await fixture(t);
  const path = join(f.root, 'shared');
  await mkdir(path);
  await f.world(world => {
    world.cells = [{ profile: 'default', state: 'serving' }, { profile: 'alpha', state: 'serving' },
      { profile: 'beta', state: 'degraded' }, { profile: 'gamma', state: 'invalid' }];
    world.mappings = { alpha: { [path]: 'x' }, beta: { [path]: 'y,z' } };
  });
  const { call } = await f.start();
  const before = await call('GET', '/api/workspaces');
  assert.deepEqual(before.body.unregistered, [{ path, profile: 'alpha', projects: ['x'] }, { path, profile: 'beta', projects: ['y', 'z'] }]);
  assert.deepEqual(before.body.cells.map((cell: { profile: string; state: string }) => [cell.profile, cell.state]),
    [['default', 'serving'], ['alpha', 'serving'], ['beta', 'degraded'], ['gamma', 'invalid']]);
  assert.equal(before.body.cells[3].configHash, null);
  await f.resetCalls();
  const reply = await call('POST', '/api/workspaces', { path });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body.workspace.bindings, [{ profile: 'alpha', projects: ['x'] }, { profile: 'beta', projects: ['y', 'z'] }]);
  assert.deepEqual(reply.body.init.map((row: { profile: string; memoryPolicy: string }) => [row.profile, row.memoryPolicy]),
    [['alpha', 'inserted'], ['beta', 'inserted']]);
  const argv = (await f.calls()).map(row => row.argv);
  assert.deepEqual(argv[0], ['--json', 'cell', 'list']);
  assert.deepEqual(argv.slice(1, 4).map(row => row[1]).sort(), ['alpha', 'beta', 'default']);
  assert.ok(argv.slice(1, 4).every(row => row.slice(2).join(' ') === '--json config list'));
  assert.deepEqual(argv.slice(4), [['--profile', 'alpha', '--json', 'init', path], ['--profile', 'beta', '--json', 'init', path]]);
  assert.deepEqual((await call('GET', '/api/workspaces')).body.unregistered, []);
});

test('symlinks, the root, paths outside it, nesting and existence conflicts are refused without writing', async t => {
  const f = await fixture(t);
  const target = join(f.root, 'real');
  const mapped = join(f.root, 'mapped');
  for (const dir of [target, mapped, join(mapped, 'inner'), join(f.root, 'existing')]) await mkdir(dir);
  await symlink(target, join(f.root, 'link'));
  await f.world(world => { world.mappings = { default: { [mapped]: 'alpha' } }; });
  const { call } = await f.start();
  const registered = join(f.root, 'registered');
  assert.equal((await addNew(call, registered)).status, 200);
  await mkdir(join(registered, 'sub'));
  await writeFile(join(f.root, 'file.txt'), '');
  await f.resetCalls();
  const refusals: [unknown, number][] = [
    [{ path: f.root }, 403],
    [{ path: join(f.outside, 'x') }, 403],
    [{ path: f.outside }, 403],
    [{ path: join(f.root, 'link') }, 403],
    [{ path: join(f.root, 'link', 'sub') }, 403],
    [{ path: join(registered, 'sub') }, 409],
    [{ path: join(mapped, 'inner') }, 409],
    [{ path: registered }, 409],
    [{ path: join(f.root, 'missing') }, 409],
    [{ path: join(f.root, 'missing-parent', 'x') }, 409],
    [{ path: join(f.root, 'file.txt') }, 409],
    [{ path: join(f.root, 'n'.repeat(65)) }, 400],
    [{ path: join(f.root, 'quote"d') }, 400],
    [{ path: `${f.root}/a/../b` }, 400],
    [{ path: join(f.root, 'existing'), name: 'x' }, 400],
    // The old shape: a new folder is made by the directories route, never by this one.
    [{ path: join(f.root, 'existing'), create: false }, 400],
    [{ path: 'relative' }, 400],
  ];
  for (const [body, status] of refusals) {
    const reply = await call('POST', '/api/workspaces', body);
    assert.equal(reply.status, status, `${JSON.stringify(body)} → ${JSON.stringify(reply.body)}`);
  }
  // A registered workspace's ancestor would nest it.
  await mkdir(join(f.root, 'outer'));
  assert.equal((await addNew(call, join(f.root, 'outer', 'inner'))).status, 200);
  assert.equal((await call('POST', '/api/workspaces', { path: join(f.root, 'outer') })).status, 409);
  assert.deepEqual((await f.registry()).workspaces.map((row: { path: string }) => row.path), [registered, join(f.root, 'outer', 'inner')]);
  assert.equal((await f.calls()).filter(row => row.argv.includes('init')).length, 1);
  assert.equal(existsSync(join(target, 'sub')), false);
});

test('a failed init keeps the registration and returns pf\'s own text', async t => {
  const f = await fixture(t, { initFails: true });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  const reply = await addNew(call, path);
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.init, [{ ok: false, profile: null, error: `CORE-500: init: ${path} refused by fixture` }]);
  assert.deepEqual((await call('GET', '/api/workspaces')).body.workspaces, [{ path, name: 'proj', bindings: [] }]);
  await f.world(world => { world.initFails = false; });
  const retried = await call('POST', '/api/workspaces/init', { path, profile: null });
  assert.deepEqual(retried.body, { init: { ok: true, profile: null, notesFile: 'AGENTS.md', memoryPolicy: 'unmapped' } });
  assert.equal((await call('POST', '/api/workspaces/init', { path: join(f.root, 'other'), profile: null })).status, 404);
  assert.equal((await call('POST', '/api/workspaces/init', { path, profile: 'missing' })).status, 409);
  assert.equal((await call('POST', '/api/workspaces/init', { path, profile: 'Bad Name' })).status, 400);
});

test('binding checks every project, writes with the expected hash, then initializes; 422 and CORE-409 write nothing', async t => {
  const f = await fixture(t, { cells: [{ profile: 'default', state: 'serving' }, { profile: 'gamma', state: 'invalid' }] });
  // The Cell maps another directory too: pf never lets a write clear a Cell's last mapping.
  await f.world(world => { world.mappings = { default: { [join(f.root, 'elsewhere')]: 'alpha' } }; });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  assert.equal((await addNew(call, path)).status, 200);
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash as string;
  assert.match(hash, /^[a-f0-9]{64}$/);
  const section = `[workspace."${path}"]`;

  await f.resetCalls();
  const missing = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha', 'nope'], expectHash: hash });
  assert.equal(missing.status, 422);
  assert.deepEqual(missing.body.projects, [{ name: 'alpha', ok: true }, { name: 'nope', ok: false }]);
  assert.equal((await f.calls()).some(row => row.argv.includes('config') && row.argv.includes('set')), false);

  const stale = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha'], expectHash: 'f'.repeat(64) });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'CORE-409');
  assert.equal(stale.body.source, 'pf');
  assert.match(stale.body.error, /changed since it was read/);
  assert.deepEqual((await call('GET', '/api/workspaces')).body.workspaces[0].bindings, []);

  await f.resetCalls();
  const bound = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha', 'beta'], expectHash: hash });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  assert.deepEqual(bound.body, {
    workspace: { path, name: 'proj', bindings: [{ profile: 'default', projects: ['alpha', 'beta'] }] },
    init: { ok: true, profile: 'default', notesFile: 'AGENTS.md', memoryPolicy: 'inserted' },
  });
  assert.deepEqual((await f.calls()).map(row => row.argv), [
    ['--json', 'cell', 'list'],
    ['--profile', 'default', '--json', 'config', 'list'],
    ['--profile', 'default', '--json', 'projects', 'get', 'alpha'],
    ['--profile', 'default', '--json', 'projects', 'get', 'beta'],
    ['--profile', 'default', '--json', 'config', 'list'],
    ['--profile', 'default', '--json', 'config', 'set', section, 'projects=alpha,beta', '--expect-hash', hash],
    ['--profile', 'default', '--json', 'init', path],
    ['--json', 'cell', 'list'],
    ['--profile', 'default', '--json', 'config', 'list'],
  ]);

  const index = (await call('GET', '/api/workspaces')).body;
  const next = index.cells[0].configHash as string;
  assert.notEqual(next, hash);
  await f.resetCalls();
  // init wrote [memory_policy."<path>".default]; pf refuses a file that keeps it without the mapping, so clearing
  // removes the table list by list (each a CAS on the hash the previous write left) before the section.
  const cleared = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: [], expectHash: next });
  assert.deepEqual(cleared.body, { workspace: { path, name: 'proj', bindings: [] }, init: null });
  const edits = (await f.calls()).map(row => row.argv);
  const hashes = edits.filter(argv => argv.includes('--expect-hash')).map(argv => argv.at(-1));
  assert.deepEqual(edits.slice(2, 8), [
    ['--profile', 'default', '--json', 'config', 'list'],
    ['--profile', 'default', '--json', 'config', 'unset', 'memory_policy.default.record', '--workspace', path, '--expect-hash', next],
    ['--profile', 'default', '--json', 'config', 'list'],
    ['--profile', 'default', '--json', 'config', 'unset', 'memory_policy.default.skip', '--workspace', path, '--expect-hash', hashes[1]],
    ['--profile', 'default', '--json', 'config', 'list'],
    ['--profile', 'default', '--json', 'config', 'unset', section, '--expect-hash', hashes[2]],
  ]);
  assert.equal(new Set([next, ...hashes]).size, 3);
  const world = JSON.parse(await readFile(join(f.base, 'tools', 'pf-state.json'), 'utf8'));
  assert.deepEqual(world.policy.default, {});
  assert.deepEqual(Object.keys(world.mappings.default), [join(f.root, 'elsewhere')]);

  const invalid = await call('PUT', '/api/workspaces/binding', { path, profile: 'gamma', projects: ['alpha'], expectHash: next });
  assert.equal(invalid.status, 409);
  assert.equal(invalid.body.source, undefined);
  assert.equal((await call('PUT', '/api/workspaces/binding', { path: join(f.root, 'x'), profile: 'default', projects: [], expectHash: next })).status, 404);
  for (const body of [{ path, profile: 'default', projects: ['a', 'a'], expectHash: next }, { path, profile: 'default', projects: ['-x'], expectHash: next },
    { path, profile: 'default', projects: [], expectHash: 'nothex' }, { path, profile: 'default', projects: [] }]) {
    assert.equal((await call('PUT', '/api/workspaces/binding', body)).status, 400, JSON.stringify(body));
  }
});

test('a workspace a Cell still maps cannot be removed until its projects are cleared; removing never deletes the directory', async t => {
  const f = await fixture(t);
  await f.world(world => { world.mappings = { default: { [join(f.root, 'elsewhere')]: 'beta' } }; });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  await addNew(call, path);
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha'], expectHash: hash });
  const refused = await call('DELETE', `/api/workspaces?path=${q(path)}`);
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body.profiles, ['default']);
  // Clearing works although init gave the mapping a memory_policy table (the review's dead end: clear refused, remove refused).
  const current = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  const cleared = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: [], expectHash: current });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual((await call('DELETE', `/api/workspaces?path=${q(path)}`)).body, { removed: true });
  assert.ok(existsSync(path));
  assert.deepEqual((await call('GET', '/api/workspaces')).body.workspaces, []);
  assert.equal((await call('DELETE', `/api/workspaces?path=${q(path)}`)).status, 404);
  assert.equal((await call('DELETE', '/api/workspaces')).status, 400);
});

test('rename and reorder persist across a restart; a damaged registry reads 503 and the next add moves it aside', async t => {
  const f = await fixture(t);
  const first = await f.start();
  const a = join(f.root, 'a');
  const b = join(f.root, 'b');
  for (const path of [a, b]) assert.equal((await addNew(first.call, path)).status, 200);
  assert.equal((await first.call('PATCH', '/api/workspaces', { path: a, name: 'Alpha 项目' })).status, 200);
  const reordered = await first.call('PATCH', '/api/workspaces', { order: [b, a] });
  assert.deepEqual(reordered.body.workspaces.map((row: { name: string }) => row.name), ['b', 'Alpha 项目']);
  for (const body of [{ order: [a] }, { order: [a, a] }, { order: [a, b, join(f.root, 'c')] }, { path: a, name: 'x'.repeat(65) },
    { path: a, name: 'bad\nname' }, { path: a, name: '  ' }, { path: a }]) {
    assert.equal((await first.call('PATCH', '/api/workspaces', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await first.call('PATCH', '/api/workspaces', { path: join(f.root, 'c'), name: 'c' })).status, 404);

  const restarted = await f.start();
  assert.deepEqual((await restarted.call('GET', '/api/workspaces')).body.workspaces.map((row: { path: string; name: string }) => [row.path, row.name]),
    [[b, 'b'], [a, 'Alpha 项目']]);
  assert.equal((await stat(join(f.state, 'workspaces.json'))).mode & 0o777, 0o600);

  await writeFile(join(f.state, 'workspaces.json'), '{"version":1,"workspaces":[{"path":"relative"}]}');
  const damaged = await f.start();
  assert.equal((await damaged.call('GET', '/api/workspaces')).status, 503);
  assert.equal(damaged.service.registered(), undefined);
  await assert.rejects(damaged.service.scope.pairs(), (error: HttpError) => error.status === 503);
  const c = join(f.root, 'c');
  assert.equal((await addNew(damaged.call, c)).status, 200);
  assert.deepEqual((await damaged.call('GET', '/api/workspaces')).body.workspaces.map((row: { path: string }) => row.path), [c]);
  assert.equal((await readdir(f.state)).filter(name => name.startsWith('workspaces.json.damaged-')).length, 1);
});

test('project candidates come from projects list and degrade to manual entry on an AIHub without polyforge#290', async t => {
  const f = await fixture(t);
  const { call } = await f.start();
  const ok = await call('GET', '/api/workspaces/projects?profile=default');
  assert.deepEqual(ok.body, { candidates: [{ name: 'alpha', description: 'the alpha line' }, { name: 'beta' }] });
  assert.deepEqual((await f.calls()).at(-1)?.argv, ['--profile', 'default', '--json', 'projects', 'list']);
  for (const [mode, reason] of [['forbidden', 'unsupported'], ['down', 'unavailable']]) {
    await f.world(world => { world.projectsList = mode; });
    assert.deepEqual((await call('GET', '/api/workspaces/projects?profile=default')).body, { candidates: null, reason }, mode);
  }
  for (const query of ['', '?profile=', '?profile=Bad', '?profile=a&profile=b', '?profile=a&x=1']) {
    assert.equal((await call('GET', `/api/workspaces/projects${query}`)).status, 400, query);
  }
});

test('narrowing the projects drops the memory_policy tables of the dropped projects first', async t => {
  const f = await fixture(t);
  const path = join(f.root, 'proj');
  await mkdir(path);
  await f.world(world => {
    world.mappings = { default: { [path]: 'alpha,beta' } };
    world.policy = { default: { [path]: { default: ['record', 'skip'], beta: ['record'] } } };
  });
  const { call } = await f.start();
  assert.equal((await call('POST', '/api/workspaces', { path })).status, 200);
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  await f.resetCalls();
  const narrowed = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha'], expectHash: hash });
  assert.equal(narrowed.status, 200, JSON.stringify(narrowed.body));
  assert.deepEqual(narrowed.body.workspace.bindings, [{ profile: 'default', projects: ['alpha'] }]);
  assert.deepEqual(narrowed.body.init, { ok: true, profile: 'default', notesFile: 'AGENTS.md', memoryPolicy: 'unchanged' });
  const edits = (await f.calls()).map(row => row.argv).filter(argv => argv[3] === 'config' && argv[4] !== 'list');
  assert.deepEqual(edits.map(argv => argv.slice(4, 6)), [['unset', 'memory_policy.beta.record'], ['set', `[workspace."${path}"]`]]);
  const world = JSON.parse(await readFile(join(f.base, 'tools', 'pf-state.json'), 'utf8'));
  assert.deepEqual(world.policy.default, { [path]: { default: ['record', 'skip'] } });
});

test('clearing a Cell\'s only workspace is refused before any write, names the Cell and how to proceed', async t => {
  const f = await fixture(t, { cells: [{ profile: 'default', state: 'serving' }, { profile: 'alpha', state: 'serving' }] });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  await addNew(call, path);
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha'], expectHash: hash });
  const current = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  await f.resetCalls();
  const refused = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: [], expectHash: current });
  assert.equal(refused.status, 409);
  // pf refuses removing the default Cell, so its message offers only binding another workspace.
  assert.deepEqual(refused.body, { error: '这是 Cell default 唯一的工作空间：请先给 Cell default 绑定其他工作空间（默认 Cell 不能移除）。', cell: 'default' });
  assert.equal((await f.calls()).some(row => row.argv.includes('unset')), false);
  assert.deepEqual((await call('GET', '/api/workspaces')).body.workspaces[0].bindings, [{ profile: 'default', projects: ['alpha'] }]);

  const alpha = (await call('GET', '/api/workspaces')).body.cells.find((cell: { profile: string }) => cell.profile === 'alpha').configHash;
  const bound = await call('PUT', '/api/workspaces/binding', { path, profile: 'alpha', projects: ['alpha'], expectHash: alpha });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  const next = (await call('GET', '/api/workspaces')).body.cells.find((cell: { profile: string }) => cell.profile === 'alpha').configHash;
  await f.resetCalls();
  const other = await call('PUT', '/api/workspaces/binding', { path, profile: 'alpha', projects: [], expectHash: next });
  assert.equal(other.status, 409);
  assert.deepEqual(other.body, { error: '这是 Cell alpha 唯一的工作空间：请先给 Cell alpha 绑定其他工作空间，或在 Cells 中移除 Cell alpha。', cell: 'alpha' });
  assert.equal((await f.calls()).some(row => row.argv.includes('unset')), false);
});

test('a Cell whose config cannot be read is marked unreadable: its mappings are unknown, so removal and binding refuse', async t => {
  const f = await fixture(t, { cells: [{ profile: 'default', state: 'serving' }, { profile: 'beta', state: 'degraded' }] });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  await addNew(call, path);
  await f.world(world => { world.configListFails = ['beta']; });
  const { body: index } = await call('GET', '/api/workspaces');
  assert.deepEqual(index.cells.map((cell: Record<string, unknown>) => [cell.profile, cell.configHash === null, cell.unreadable]),
    [['default', false, undefined], ['beta', true, true]]);
  const removal = await call('DELETE', `/api/workspaces?path=${q(path)}`);
  assert.equal(removal.status, 409);
  assert.deepEqual(removal.body.unreadable, ['beta']);
  assert.equal((await f.registry()).workspaces.length, 1);
  const bind = await call('PUT', '/api/workspaces/binding', { path, profile: 'beta', projects: ['alpha'], expectHash: 'absent' });
  assert.equal(bind.status, 409);
  assert.equal(bind.body.error, '当前无法读取该 Cell 的配置。');
  await f.world(world => { world.configListFails = []; });
  assert.deepEqual((await call('DELETE', `/api/workspaces?path=${q(path)}`)).body, { removed: true });
});

test('the index is shared for 10 s, re-read after own pf writes, and degrades when pf cannot be read', async t => {
  const f = await fixture(t);
  const { call, service } = await f.start();
  const path = join(f.root, 'proj');
  await addNew(call, path);
  await f.resetCalls();
  await call('GET', '/api/workspaces');
  await call('GET', '/api/workspaces');
  assert.equal((await f.calls()).filter(row => row.argv.join(' ') === '--json cell list').length, 1);
  f.clock.now += 10_000;
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  assert.equal((await f.calls()).filter(row => row.argv.join(' ') === '--json cell list').length, 2);
  await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha', 'beta'], expectHash: hash });
  assert.deepEqual(await service.scope.pairs(path), [
    { workspace: path, profile: 'default', project: 'alpha' }, { workspace: path, profile: 'default', project: 'beta' }]);
  assert.deepEqual(await service.scope.pairs(), await service.scope.pairs(path));
  await assert.rejects(service.scope.pairs(join(f.root, 'unregistered')), (error: HttpError) => error.status === 404);
  assert.equal(service.workspaceOf(join(path, 'src')), path);
  assert.equal(service.workspaceOf(f.root), undefined);

  await f.world(world => { world.cellListFails = true; });
  assert.equal((await call('GET', '/api/workspaces')).body.unavailable, undefined);
  f.clock.now += 10_000;
  const degraded = (await call('GET', '/api/workspaces')).body;
  assert.match(degraded.unavailable, /DAEMON-410/);
  assert.deepEqual(degraded.workspaces, [{ path, name: 'proj', bindings: [] }]);
  assert.deepEqual(degraded.cells, []);
  assert.equal(await service.scope.pairs(), undefined);
  assert.equal((await call('DELETE', `/api/workspaces?path=${q(path)}`)).status, 503);
});

test('directory browsing labels entries and refuses symlinks, missing paths and paths outside the root', async t => {
  const f = await fixture(t);
  const mapped = join(f.root, 'mapped');
  for (const dir of ['a', 'a/inner', 'free', '.hidden', 'mapped', 'mapped/deep', 'parent', 'parent/child']) await mkdir(join(f.root, dir));
  await writeFile(join(f.root, 'file.txt'), 'x');
  await symlink(join(f.root, 'free'), join(f.root, 'link'));
  await f.world(world => { world.mappings = { default: { [mapped]: 'alpha', [join(f.root, 'parent', 'child')]: 'beta' } }; });
  const { call } = await f.start();
  await call('POST', '/api/workspaces', { path: join(f.root, 'a') });
  const top = await call('GET', '/api/workspaces/directories');
  assert.equal(top.status, 200, JSON.stringify(top.body));
  assert.deepEqual(top.body, { path: f.root, parent: null, state: 'contains', truncated: false, entries: [
    { name: 'a', path: join(f.root, 'a'), state: 'workspace' },
    { name: 'free', path: join(f.root, 'free'), state: 'free' },
    { name: 'mapped', path: mapped, state: 'free' },
    { name: 'parent', path: join(f.root, 'parent'), state: 'contains' },
  ] });
  const inner = await call('GET', `/api/workspaces/directories?path=${q(join(f.root, 'a'))}`);
  assert.deepEqual(inner.body, { path: join(f.root, 'a'), parent: f.root, state: 'workspace', truncated: false,
    entries: [{ name: 'inner', path: join(f.root, 'a', 'inner'), state: 'inside' }] });
  assert.equal((await call('GET', `/api/workspaces/directories?path=${q(join(mapped))}`)).body.entries[0].state, 'inside');
  assert.equal((await call('GET', `/api/workspaces/directories?path=${q(join(f.root, 'free'))}`)).body.state, 'free');
  // Dot directories only on request; any other query is refused.
  const hidden = await call('GET', `/api/workspaces/directories?path=${q(f.root)}&hidden=1`);
  assert.deepEqual(hidden.body.entries.map((entry: { name: string }) => entry.name), ['.hidden', 'a', 'free', 'mapped', 'parent']);
  for (const query of ['hidden=0', 'hidden=1&hidden=1', 'other=1']) {
    assert.equal((await call('GET', `/api/workspaces/directories?${query}`)).status, 400, query);
  }
  assert.equal((await call('GET', `/api/workspaces/directories?path=${q(join(f.root, 'link'))}`)).status, 403);
  assert.equal((await call('GET', `/api/workspaces/directories?path=${q(f.outside)}`)).status, 403);
  assert.equal((await call('GET', `/api/workspaces/directories?path=${q(join(f.root, 'missing'))}`)).status, 404);
  assert.equal((await call('GET', '/api/workspaces/directories?path=relative')).status, 400);
  assert.equal((await call('PUT', '/api/workspaces/directories', {})).status, 405);
});

test('removing a Cell\'s only workspace names that Cell up front; another mapping keeps the plain refusal', async t => {
  const f = await fixture(t);
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  await addNew(call, path);
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  assert.equal((await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha'], expectHash: hash })).status, 200);
  const only = await call('DELETE', `/api/workspaces?path=${q(path)}`);
  assert.equal(only.status, 409);
  assert.deepEqual(only.body, { error: '这是 Cell default 唯一的工作空间：请先给 Cell default 绑定其他工作空间（默认 Cell 不能移除）。', profiles: ['default'] });
  await f.world(world => { world.mappings.default[join(f.root, 'elsewhere')] = 'beta'; });
  const mapped = await call('DELETE', `/api/workspaces?path=${q(path)}`);
  assert.deepEqual(mapped.body, { error: '该工作空间仍有 Cell 映射，请先清空其项目配置。', profiles: ['default'] });
  assert.equal((await f.registry()).workspaces.length, 1);
});

test('creating a folder makes one 0750 directory below the root and registers nothing; a refusal says nothing changed', async t => {
  const f = await fixture(t);
  await mkdir(join(f.root, 'real'));
  await symlink(join(f.root, 'real'), join(f.root, 'link'));
  await writeFile(join(f.root, 'file.txt'), 'x');
  const { call } = await f.start();
  const path = join(f.root, 'real', 'new');
  assert.deepEqual(await call('POST', '/api/workspaces/directories', { path }), { status: 200, body: { ok: true, path } });
  assert.equal((await stat(path)).mode & 0o777, 0o750);
  assert.deepEqual((await call('GET', '/api/workspaces')).body.workspaces, []);
  assert.equal((await f.calls()).some(row => row.argv.includes('init')), false);
  const refusals: [unknown, number][] = [
    [{ path }, 409],
    [{ path: join(f.root, 'file.txt') }, 409],
    [{ path: f.root }, 403],
    [{ path: join(f.outside, 'x') }, 403],
    [{ path: join(f.root, 'link', 'x') }, 403],
    [{ path: join(f.root, 'missing', 'x') }, 409],
    [{ path: join(f.root, 'n'.repeat(65)) }, 400],
    [{ path: join(f.root, 'quote"d') }, 400],
    [{ path: `${f.root}/a/../b` }, 400],
    [{ path: 'relative' }, 400],
    [{ path: join(f.root, 'x'), create: true }, 400],
  ];
  for (const [body, status] of refusals) {
    const reply = await call('POST', '/api/workspaces/directories', body);
    assert.equal(reply.status, status, `${JSON.stringify(body)} → ${JSON.stringify(reply.body)}`);
    assert.equal(reply.body.ok, false);
    assert.equal(reply.body.outcome, 'refused');
  }
  assert.equal((await call('POST', '/api/workspaces/directories?path=x', { path: join(f.root, 'q') })).status, 400);
  assert.equal(existsSync(join(f.outside, 'x')), false);
  assert.equal(existsSync(join(f.root, 'real', 'x')), false);
  assert.equal(existsSync(join(f.root, 'q')), false);
});

test('renaming refuses a workspace, a folder inside or holding one, pf mappings, symlinks and a taken name', async t => {
  const f = await fixture(t);
  for (const dir of ['free', 'taken', 'ws', 'ws/sub', 'outer', 'outer/ws2', 'mapped', 'holder', 'holder/m', 'real']) await mkdir(join(f.root, dir));
  await writeFile(join(f.root, 'file.txt'), 'x');
  await symlink(join(f.root, 'real'), join(f.root, 'link'));
  await f.world(world => {
    world.mappings = { default: { [join(f.root, 'mapped')]: 'alpha', [join(f.root, 'holder', 'm')]: 'beta', [join(f.root, 'gone')]: 'beta' } };
  });
  const { call } = await f.start();
  for (const path of [join(f.root, 'ws'), join(f.root, 'outer', 'ws2')]) {
    assert.equal((await call('POST', '/api/workspaces', { path })).status, 200);
  }
  const rename = (path: string, name: string) => call('PATCH', '/api/workspaces/directories', { path, name });
  const refusals: [string, string, number, RegExp?][] = [
    [join(f.root, 'ws'), 'renamed', 409, /已登记的工作空间/],
    [join(f.root, 'ws', 'sub'), 'renamed', 409, /位于工作空间内/],
    [join(f.root, 'outer'), 'renamed', 409, /包含工作空间/],
    [join(f.root, 'mapped'), 'renamed', 409, /pf 映射/],
    [join(f.root, 'holder'), 'renamed', 409, /pf 映射/],
    // The new name is a path pf maps.
    [join(f.root, 'free'), 'gone', 409, /pf 映射/],
    // rename(2) would replace an empty directory.
    [join(f.root, 'free'), 'taken', 409, /同名/],
    [join(f.root, 'free'), 'file.txt', 409, /同名/],
    [join(f.root, 'link'), 'renamed', 403, /符号链接/],
    [join(f.root, 'link', 'x'), 'renamed', 403, /符号链接/],
    [join(f.root, 'file.txt'), 'renamed', 409],
    [join(f.root, 'missing'), 'renamed', 404],
    [f.outside, 'renamed', 403],
    [f.root, 'renamed', 403],
    [join(f.root, 'free'), 'a/b', 400],
    [join(f.root, 'free'), '..', 400],
    [join(f.root, 'free'), 'free', 400],
    [join(f.root, 'free'), 'quote"d', 400],
  ];
  for (const [path, name, status, message] of refusals) {
    const reply = await rename(path, name);
    assert.equal(reply.status, status, `${path} → ${name}: ${JSON.stringify(reply.body)}`);
    assert.equal(reply.body.outcome, 'refused');
    if (message) assert.match(reply.body.error, message);
  }
  for (const dir of ['free', 'taken', 'ws', 'outer', 'mapped', 'real', 'link']) assert.ok(existsSync(join(f.root, dir)), dir);
  assert.equal((await call('PATCH', '/api/workspaces/directories', { path: join(f.root, 'free') })).status, 400);

  const target = join(f.root, '新名字');
  assert.deepEqual(await rename(join(f.root, 'free'), '新名字'), { status: 200, body: { ok: true, path: target } });
  assert.ok(existsSync(target) && !existsSync(join(f.root, 'free')));
  // Mappings pf cannot show might key the folder: refused until pf can be read again.
  await f.world(world => { world.configListFails = ['default']; });
  const unreadable = await rename(target, 'again');
  assert.equal(unreadable.status, 409);
  assert.deepEqual(unreadable.body.unreadable, ['default']);
  await f.world(world => { world.configListFails = []; world.cellListFails = true; });
  assert.equal((await rename(target, 'again')).status, 503);
  assert.ok(existsSync(target));
});

test('deleting takes only an empty folder no workspace or pf mapping keys; a symlink is never followed', async t => {
  const f = await fixture(t);
  for (const dir of ['empty', 'full', 'ws', 'ws/sub', 'outer', 'outer/ws2', 'mapped', 'real', 'real/keep']) await mkdir(join(f.root, dir));
  await writeFile(join(f.root, 'full', '.keep'), 'x');
  await symlink(join(f.root, 'real'), join(f.root, 'link'));
  await f.world(world => { world.mappings = { default: { [join(f.root, 'mapped')]: 'alpha' } }; });
  const { call } = await f.start();
  for (const path of [join(f.root, 'ws'), join(f.root, 'outer', 'ws2')]) {
    assert.equal((await call('POST', '/api/workspaces', { path })).status, 200);
  }
  const remove = (path: string) => call('DELETE', `/api/workspaces/directories?path=${q(path)}`);
  const refusals: [string, number, RegExp?][] = [
    [join(f.root, 'full'), 409, /只能删除空目录/],
    [join(f.root, 'ws'), 409, /已登记的工作空间/],
    [join(f.root, 'ws', 'sub'), 409, /位于工作空间内/],
    [join(f.root, 'outer'), 409, /包含工作空间/],
    [join(f.root, 'mapped'), 409, /pf 映射/],
    [join(f.root, 'link'), 403, /符号链接/],
    [join(f.root, 'link', 'keep'), 403, /符号链接/],
    [join(f.root, 'missing'), 404],
    [f.root, 403],
    [f.outside, 403],
  ];
  for (const [path, status, message] of refusals) {
    const reply = await remove(path);
    assert.equal(reply.status, status, `${path}: ${JSON.stringify(reply.body)}`);
    assert.equal(reply.body.outcome, 'refused');
    if (message) assert.match(reply.body.error, message);
  }
  for (const dir of ['full', 'full/.keep', 'ws/sub', 'outer', 'mapped', 'real/keep', 'link']) assert.ok(existsSync(join(f.root, dir)), dir);
  assert.ok(existsSync(f.outside));
  assert.equal((await call('DELETE', '/api/workspaces/directories')).status, 400);
  assert.equal((await call('DELETE', `/api/workspaces/directories?path=${q(join(f.root, 'empty'))}&path=${q(join(f.root, 'full'))}`)).status, 400);

  assert.deepEqual(await remove(join(f.root, 'empty')), { status: 200, body: { ok: true, path: join(f.root, 'empty') } });
  assert.equal(existsSync(join(f.root, 'empty')), false);
  assert.equal((await f.registry()).workspaces.length, 2);
});
