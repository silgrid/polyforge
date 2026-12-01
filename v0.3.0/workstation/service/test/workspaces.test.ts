// carries: v0.3.0/workstation/service/workspaces.ts v0.3.0/workstation/service/pf-run.ts v0.3.0/workstation/service/workspace-index.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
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

  async function start(host?: string | null) {
    const service = createWorkspaces({ pf: bin, root, state, host, now: () => clock.now });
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
type Call_ = (method: string, path: string, body?: unknown) => Promise<Reply>;
/** Adds a new first-level folder, as the add dialog's 「新建文件夹」 does. */
const addNew = (call: Call_, path: string, bindings: unknown[] = []) =>
  call('POST', '/api/workspaces', { name: basename(path), create: true, bindings });
/** Adds an existing first-level folder, as 「选择已有文件夹」 and Settings' 「登记」 do. */
const addExisting = (call: Call_, path: string, bindings: unknown[] = []) =>
  call('POST', '/api/workspaces', { name: basename(path), create: false, bindings });
const register = (state: string, paths: string[]) => writeFile(join(state, 'workspaces.json'), JSON.stringify({ version: 1,
  workspaces: paths.map(path => ({ path, name: basename(path), addedAt: '2026-11-30T00:00:00.000Z' })) }), { mode: 0o600 });

test('a new folder is made 0750, registered 0600 and gets the unmapped first init in that folder; the index names the host root', async t => {
  const f = await fixture(t);
  const { call } = await f.start('/srv/polyforge/workspace');
  const path = join(f.root, 'proj');
  const reply = await addNew(call, path);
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
  const index = (await call('GET', '/api/workspaces')).body;
  assert.equal(index.root, f.root);
  assert.equal(index.hostRoot, '/srv/polyforge/workspace');
  // Without a host path (an older image or the Mac app) the index says so with null.
  assert.equal((await (await f.start()).call('GET', '/api/workspaces')).body.hostRoot, null);
});

test('a new folder is 0750 under the station\'s umask 077 too (mkdir\'s mode alone gives 0700 there)', async t => {
  const f = await fixture(t);
  const { call } = await f.start();
  const previous = process.umask(0o077);
  t.after(() => { process.umask(previous); });
  const path = join(f.root, 'tight');
  const reply = await addNew(call, path);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal((await stat(path)).mode & 0o777, 0o750);
});

test('adding an existing folder pf already maps initializes it once per mapping Cell, with an explicit --profile', async t => {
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
  const reply = await addExisting(call, path);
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

test('a malformed request, a bad name, a symlink, a taken or missing folder and nesting are refused without writing', async t => {
  const f = await fixture(t);
  const mapped = join(f.root, 'mapped');
  for (const dir of ['real', 'mapped', 'mapped/inner', 'existing', 'outer', 'outer/inner']) await mkdir(join(f.root, dir));
  await symlink(join(f.root, 'real'), join(f.root, 'link'));
  await writeFile(join(f.root, 'file.txt'), '');
  await f.world(world => { world.mappings = { default: { [join(mapped, 'inner')]: 'alpha' } }; });
  // A workspace registered below the root's first level before this dialog existed still nests.
  await register(f.state, [join(f.root, 'outer', 'inner')]);
  const { call } = await f.start();
  const registered = join(f.root, 'registered');
  assert.equal((await addNew(call, registered)).status, 200);
  await f.resetCalls();
  const named = (name: unknown, create = true) => ({ name, create, bindings: [] });
  const refusals: [unknown, number, string?][] = [
    [{ path: join(f.root, 'existing') }, 400, '需要 name、create 与 bindings。'],
    [{ name: 'x', create: true }, 400],
    [{ name: 'x', create: 'yes', bindings: [] }, 400],
    [{ name: 'x', create: true, bindings: [], path: '/x' }, 400],
    [named(''), 400],
    [named('.hidden'), 400],
    [named('..'), 400],
    [named('a/b'), 400],
    [named('n'.repeat(65)), 400],
    [named('quote"d'), 400],
    [named('back\\slash'), 400],
    [named('tab\there'), 400],
    [named('   '), 400],
    [named(7), 400],
    [{ name: 'x', create: true, bindings: [{ profile: 'default', projects: [] }] }, 400],
    [{ name: 'x', create: true, bindings: [{ profile: 'default', projects: ['a', 'a'] }] }, 400],
    [{ name: 'x', create: true, bindings: [{ profile: 'default', projects: ['-x'] }] }, 400],
    [{ name: 'x', create: true, bindings: [{ profile: 'Bad', projects: ['alpha'] }] }, 400],
    [{ name: 'x', create: true, bindings: [{ profile: 'default', projects: ['alpha'] }, { profile: 'default', projects: ['beta'] }] }, 400],
    [{ name: 'x', create: true, bindings: [{ profile: 'default', projects: ['alpha'], extra: 1 }] }, 400],
    [{ name: 'x', create: true, bindings: {} }, 400],
    [named('existing'), 409, '已存在同名文件夹或文件。'],
    [named('file.txt'), 409, '已存在同名文件夹或文件。'],
    [named('link'), 409, '已存在同名文件夹或文件。'],
    [named('link', false), 403, '工作空间不能是符号链接。'],
    [named('missing', false), 409, '文件夹不存在。'],
    [named('file.txt', false), 409, '该路径不是文件夹。'],
    [named('registered', false), 409, '该文件夹已登记为工作空间。'],
    [named('outer', false), 409, '工作空间不能与已登记的工作空间互相嵌套。'],
    [named('mapped', false), 409, '工作空间不能与 AIHub 已映射的目录互相嵌套。'],
  ];
  for (const [body, status, error] of refusals) {
    const reply = await call('POST', '/api/workspaces', body);
    assert.equal(reply.status, status, `${JSON.stringify(body)} → ${JSON.stringify(reply.body)}`);
    if (error) assert.equal(reply.body.error, error);
  }
  assert.equal((await call('POST', '/api/workspaces?x=1', named('q'))).status, 400);
  assert.deepEqual((await f.registry()).workspaces.map((row: { path: string }) => row.path), [join(f.root, 'outer', 'inner'), registered]);
  assert.equal((await f.calls()).some(row => row.argv.includes('init')), false);
  for (const name of ['x', 'q', 'missing', '.hidden']) assert.equal(existsSync(join(f.root, name)), false, name);
  assert.equal(existsSync(join(f.root, 'real', 'link')), false);
});

test('a folder the workstation cannot write is listed read-only and refused', { skip: process.getuid?.() === 0 && 'root writes any folder' }, async t => {
  const f = await fixture(t);
  const locked = join(f.root, 'locked');
  await mkdir(locked, { mode: 0o500 });
  t.after(() => chmod(locked, 0o700));
  const { call } = await f.start();
  assert.deepEqual((await call('GET', '/api/workspaces/folders')).body.folders, [{ name: 'locked', state: 'readonly' }]);
  const reply = await addExisting(call, locked);
  assert.deepEqual(reply, { status: 403, body: { error: '主机对该文件夹没有写权限。' } });
});

test('bindings are checked before anything is made: an unwritable Cell or an unreadable project is 422 and nothing changes', async t => {
  const f = await fixture(t, { cells: [{ profile: 'default', state: 'serving' }, { profile: 'gamma', state: 'invalid' },
    { profile: 'beta', state: 'degraded' }] });
  await f.world(world => { world.configListFails = ['beta']; });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  await f.resetCalls();
  const refused = await addNew(call, path, [{ profile: 'default', projects: ['alpha', 'nope'] }, { profile: 'gamma', projects: ['alpha'] },
    { profile: 'beta', projects: ['alpha'] }]);
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.equal(refused.body.error, ['无法通过 AIHub default 读取项目 nope。', 'AIHub gamma 当前不可写。', '当前无法读取 AIHub beta 的配置。', '未做任何更改。'].join('\n'));
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(join(f.state, 'workspaces.json')), false);
  assert.equal((await f.calls()).some(row => row.argv.includes('set') || row.argv.includes('init')), false);
  // Bindings need pf: when it cannot be read nothing is made either.
  await f.world(world => { world.cellListFails = true; });
  const down = await addNew(call, path, [{ profile: 'default', projects: ['alpha'] }]);
  assert.equal(down.status, 503);
  assert.match(down.body.error, /DAEMON-410/);
  assert.equal(existsSync(path), false);
});

test('an add with bindings maps each Cell with the hash read just before, then initializes once per bound Cell', async t => {
  const f = await fixture(t, { cells: [{ profile: 'default', state: 'serving' }, { profile: 'alpha', state: 'serving' }] });
  // pf keeps a mapping per Cell already: the new section is one more.
  await f.world(world => { world.mappings = { default: { [join(f.root, 'elsewhere')]: 'beta' } }; });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash as string;
  await f.resetCalls();
  const reply = await addNew(call, path, [{ profile: 'default', projects: ['alpha', 'beta'] }]);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body, {
    workspace: { path, name: 'proj', bindings: [{ profile: 'default', projects: ['alpha', 'beta'] }] },
    init: [{ ok: true, profile: 'default', notesFile: 'AGENTS.md', memoryPolicy: 'inserted' }],
  });
  const argv = (await f.calls()).map(row => row.argv);
  // A fresh read of the Cells (their configs in parallel), the checks, the write, the init, and the read for the answer.
  const reads = (rows: string[][]) => rows.map(row => row.join(' ')).sort();
  const fresh = ['--json cell list', '--profile alpha --json config list', '--profile default --json config list'];
  assert.equal(argv.length, 11);
  assert.deepEqual(reads(argv.slice(0, 3)), fresh);
  assert.deepEqual(argv.slice(3, 8), [
    ['--profile', 'default', '--json', 'projects', 'get', 'alpha'],
    ['--profile', 'default', '--json', 'projects', 'get', 'beta'],
    ['--profile', 'default', '--json', 'config', 'list'],
    ['--profile', 'default', '--json', 'config', 'set', `[workspace."${path}"]`, 'projects=alpha,beta', '--expect-hash', hash],
    ['--profile', 'default', '--json', 'init', path],
  ]);
  assert.deepEqual(reads(argv.slice(8)), fresh);
  assert.deepEqual((await call('GET', '/api/workspaces')).body.workspaces, [reply.body.workspace]);
});

test('a binding pf refuses lands in bindingErrors: the folder stays registered and the others are written', async t => {
  const f = await fixture(t, { cells: [{ profile: 'default', state: 'serving' }, { profile: 'alpha', state: 'serving' }] });
  await f.world(world => { world.configSetFails = ['default']; });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  const reply = await addNew(call, path, [{ profile: 'default', projects: ['alpha'] }, { profile: 'alpha', projects: ['beta'] }]);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body, {
    workspace: { path, name: 'proj', bindings: [{ profile: 'alpha', projects: ['beta'] }] },
    init: [{ ok: true, profile: 'alpha', notesFile: 'AGENTS.md', memoryPolicy: 'inserted' }],
    bindingErrors: [{ profile: 'default', error: 'nested mapping refused by fixture', code: 'CORE-400' }],
  });
  assert.deepEqual((await f.registry()).workspaces.map((row: { path: string }) => row.path), [path]);
  // Every binding refused: the unmapped first init still runs.
  await f.world(world => { world.configSetFails = true; });
  const other = join(f.root, 'other');
  const failed = await addNew(call, other, [{ profile: 'alpha', projects: ['alpha'] }]);
  assert.deepEqual(failed.body.init, [{ ok: true, profile: null, notesFile: 'AGENTS.md', memoryPolicy: 'unmapped' }]);
  assert.deepEqual(failed.body.bindingErrors, [{ profile: 'alpha', error: 'nested mapping refused by fixture', code: 'CORE-400' }]);
  assert.deepEqual(failed.body.workspace.bindings, []);
});

test('a registry write that fails takes back the folder it made', async t => {
  const f = await fixture(t);
  const { call } = await f.start();
  // The registry file turns into a non-empty directory after the service read it: the atomic rename fails.
  await mkdir(join(f.state, 'workspaces.json', 'blocker'), { recursive: true });
  const path = join(f.root, 'proj');
  assert.deepEqual(await addNew(call, path), { status: 503, body: { error: '无法保存工作空间登记表。' } });
  assert.equal(existsSync(path), false);
  // An existing folder is never removed.
  await mkdir(path);
  assert.equal((await addExisting(call, path)).status, 503);
  assert.ok(existsSync(path));
});

test('folders lists the root\'s first-level real folders a workspace can be added from, with why the others cannot', async t => {
  const f = await fixture(t);
  for (const dir of ['a', 'free', '.hidden', 'mapped', 'parent', 'parent/child', 'outer', 'outer/inner', 'quote"d', 'n'.repeat(65)]) {
    await mkdir(join(f.root, dir));
  }
  await writeFile(join(f.root, 'file.txt'), 'x');
  await symlink(join(f.root, 'free'), join(f.root, 'link'));
  await f.world(world => { world.mappings = { default: { [join(f.root, 'mapped')]: 'alpha', [join(f.root, 'parent', 'child')]: 'beta' } }; });
  await register(f.state, [join(f.root, 'outer', 'inner')]);
  const { call } = await f.start();
  assert.equal((await addExisting(call, join(f.root, 'a'))).status, 200);
  const listed = await call('GET', '/api/workspaces/folders');
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  // A folder pf maps itself can still be added (Settings' 「登记」 does that); one holding a workspace or mapping cannot.
  assert.deepEqual(listed.body, { truncated: false, folders: [
    { name: 'free', state: 'free' }, { name: 'mapped', state: 'free' }, { name: 'outer', state: 'contains' }, { name: 'parent', state: 'contains' },
  ] });
  assert.equal((await call('GET', '/api/workspaces/folders?hidden=1')).status, 400);
  assert.equal((await call('POST', '/api/workspaces/folders', {})).status, 405);
  assert.equal((await call('GET', '/api/workspaces/directories')).status, 404);
  for (let i = 0; i < 500; i++) await mkdir(join(f.root, `many-${String(i).padStart(3, '0')}`));
  const many = (await call('GET', '/api/workspaces/folders')).body;
  assert.equal(many.folders.length, 500);
  assert.equal(many.truncated, true);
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
  assert.equal((await addExisting(call, path)).status, 200);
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
  assert.deepEqual(refused.body, { error: '这是 AIHub default 唯一的工作空间，请先为它绑定其他工作空间。', cell: 'default' });
  assert.equal((await f.calls()).some(row => row.argv.includes('unset')), false);
  assert.deepEqual((await call('GET', '/api/workspaces')).body.workspaces[0].bindings, [{ profile: 'default', projects: ['alpha'] }]);

  const alpha = (await call('GET', '/api/workspaces')).body.cells.find((cell: { profile: string }) => cell.profile === 'alpha').configHash;
  const bound = await call('PUT', '/api/workspaces/binding', { path, profile: 'alpha', projects: ['alpha'], expectHash: alpha });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  const next = (await call('GET', '/api/workspaces')).body.cells.find((cell: { profile: string }) => cell.profile === 'alpha').configHash;
  await f.resetCalls();
  const other = await call('PUT', '/api/workspaces/binding', { path, profile: 'alpha', projects: [], expectHash: next });
  assert.equal(other.status, 409);
  assert.deepEqual(other.body, { error: '这是 AIHub alpha 唯一的工作空间，请先为它绑定其他工作空间，或移除该 AIHub。', cell: 'alpha' });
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
  assert.equal(bind.body.error, '当前无法读取该 AIHub 的配置。');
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

test('removing a Cell\'s only workspace names that Cell up front; another mapping keeps the plain refusal', async t => {
  const f = await fixture(t);
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  await addNew(call, path);
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  assert.equal((await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha'], expectHash: hash })).status, 200);
  const only = await call('DELETE', `/api/workspaces?path=${q(path)}`);
  assert.equal(only.status, 409);
  assert.deepEqual(only.body, { error: '这是 AIHub default 唯一的工作空间，请先为它绑定其他工作空间。', profiles: ['default'] });
  await f.world(world => { world.mappings.default[join(f.root, 'elsewhere')] = 'beta'; });
  const mapped = await call('DELETE', `/api/workspaces?path=${q(path)}`);
  assert.deepEqual(mapped.body, { error: 'AIHub default 仍映射此目录，请先清空其项目再移除。', profiles: ['default'] });
  assert.equal((await f.registry()).workspaces.length, 1);
});
