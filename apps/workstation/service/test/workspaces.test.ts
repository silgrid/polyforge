// carries: apps/workstation/service/workspaces.ts apps/workstation/service/pf-run.ts apps/workstation/service/workspace-index.ts packages/shared/src/workspaces.ts apps/workstation/service/test/pf-fixture.ts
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
import type { WorkspaceActivity } from '../workspace-index.ts';
import { createWorkspaces } from '../workspaces.ts';
import { fixturePf } from './pf-fixture.ts';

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

  async function start(host?: string | null, activity?: WorkspaceActivity) {
    const service = createWorkspaces({ pf: fixturePf(bin), root, state, host, activity, now: () => clock.now });
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://station.test');
      service.handle(req, res, url, { token: 'fixture-token', verify: () => {}, origin: new URL(url.origin) })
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
      const reply: unknown = await response.json();
      assert.ok(typeof reply === 'object' && reply !== null);
      return { status: response.status, body: reply };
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
/** The Cell's config hash as the index reads it. */
const hashOf = async (call: Call_, profile = 'default') =>
  (await call('GET', '/api/workspaces')).body.cells.find((cell: { profile: string }) => cell.profile === profile).configHash as string;
const world = async (f: { base: string }) => JSON.parse(await readFile(join(f.base, 'tools', 'pf-state.json'), 'utf8'));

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

test('Cells whose execution pf keeps closed for want of a model source still read: the index lists every Cell and their mappings', async t => {
  // owner 12-04: three Cells, two of them (polyforge, gmi-aihub) without a model-credential source (daemon.log).
  const noSource = 'no model-credential source declared for this Cell';
  const f = await fixture(t, { cells: [{ profile: 'default', state: 'serving' },
    { profile: 'polyforge', state: 'serving', execution_disabled: noSource }, { profile: 'gmi-aihub', state: 'serving', execution_disabled: noSource }],
    mappings: { polyforge: {}, 'gmi-aihub': {} } });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  assert.equal((await addNew(call, path)).status, 200);
  const index = await call('GET', '/api/workspaces');
  assert.equal(index.status, 200, JSON.stringify(index.body));
  assert.equal(index.body.unavailable, undefined);
  assert.deepEqual(index.body.cells.map((cell: { profile: string; state: string; unreadable?: true }) => [cell.profile, cell.state, cell.unreadable ?? false]),
    [['default', 'serving', false], ['polyforge', 'serving', false], ['gmi-aihub', 'serving', false]]);
  assert.deepEqual(index.body.workspaces.map((row: { path: string }) => row.path), [path]);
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
  // The mode is restored in the test body: after-hooks run in the order they were added, and the fixture's removal of
  // the whole tree was added first (a chmod after it found nothing, ENOENT, as a non-root run showed).
  try {
    const { call } = await f.start();
    assert.deepEqual((await call('GET', '/api/workspaces/folders')).body.folders, [{ name: 'locked', state: 'readonly' }]);
    const reply = await addExisting(call, locked);
    assert.deepEqual(reply, { status: 403, body: { error: '主机对该文件夹没有写权限。' } });
  } finally { await chmod(locked, 0o700); }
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
  // The Cell maps another directory already (another project: pf maps a project to one directory per Cell).
  await f.world(world => { world.mappings = { default: { [join(f.root, 'elsewhere')]: 'gamma' } }; });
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
  // The project checks run in parallel.
  assert.deepEqual(reads(argv.slice(3, 5)), ['--profile default --json projects get alpha', '--profile default --json projects get beta']);
  assert.deepEqual(argv.slice(5, 8), [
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
  // The Cell maps another directory too, with a project of its own.
  await f.world(world => { world.mappings = { default: { [join(f.root, 'elsewhere')]: 'gamma' } }; });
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
    configHash: bound.body.configHash,
  });
  const calls = (await f.calls()).map(row => row.argv);
  // The project checks run in parallel.
  assert.deepEqual(calls.slice(2, 4).map(row => row.join(' ')).sort(),
    ['--profile default --json projects get alpha', '--profile default --json projects get beta']);
  assert.deepEqual([...calls.slice(0, 2), ...calls.slice(4)], [
    ['--json', 'cell', 'list'],
    ['--profile', 'default', '--json', 'config', 'list'],
    ['--profile', 'default', '--json', 'config', 'list'],
    ['--profile', 'default', '--json', 'config', 'set', section, 'projects=alpha,beta', '--expect-hash', hash],
    ['--profile', 'default', '--json', 'init', path],
    ['--json', 'cell', 'list'],
    ['--profile', 'default', '--json', 'config', 'list'],
  ]);

  const index = (await call('GET', '/api/workspaces')).body;
  const next = index.cells[0].configHash as string;
  assert.notEqual(next, hash);
  // The answer carried the hash after the write and the init: the next write's expectHash.
  assert.equal(bound.body.configHash, next);
  await f.resetCalls();
  // init wrote [memory_policy."<path>".default]; pf refuses a file that keeps it without the mapping, so clearing
  // removes the table list by list (each a CAS on the hash the previous write left) before the section.
  const cleared = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: [], expectHash: next });
  assert.deepEqual(cleared.body, { workspace: { path, name: 'proj', bindings: [] }, init: null, configHash: await hashOf(call) });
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

test('disabling and enabling change the registry only: pf keeps the mapping, the folder stays, its sessions stay grouped', async t => {
  const f = await fixture(t);
  const { call, service } = await f.start();
  const path = join(f.root, 'proj');
  await addNew(call, path);
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  assert.equal((await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha'], expectHash: hash })).status, 200);
  await f.resetCalls();
  const disabled = await call('PATCH', '/api/workspaces', { path, disabled: true });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  assert.deepEqual(disabled.body.workspaces, [{ path, name: 'proj', bindings: [{ profile: 'default', projects: ['alpha'] }], disabled: true }]);
  assert.equal((await f.registry()).workspaces[0].disabled, true);
  // No pf write, and the folder stays; its sessions still group under it and its pairs are still read.
  assert.equal((await f.calls()).some(row => row.argv.includes('set') || row.argv.includes('unset') || row.argv.includes('init')), false);
  assert.ok(existsSync(path));
  assert.equal(service.workspaceOf(join(path, 'src')), path);
  assert.equal(service.disabledAt(join(path, 'src')), true);
  assert.deepEqual(await service.scope.pairs(), [{ workspace: path, profile: 'default', project: 'alpha' }]);
  // A disabled folder cannot be added again: it is still registered.
  assert.equal((await addExisting(call, path)).body.error, '该文件夹已登记为工作空间（已停用，可在「设置 → 工作空间」启用）。');
  const restarted = await f.start();
  assert.equal((await restarted.call('GET', '/api/workspaces')).body.workspaces[0].disabled, true);
  const enabled = await restarted.call('PATCH', '/api/workspaces', { path, disabled: false });
  assert.deepEqual(enabled.body.workspaces, [{ path, name: 'proj', bindings: [{ profile: 'default', projects: ['alpha'] }] }]);
  assert.equal('disabled' in (await f.registry()).workspaces[0], false);
  assert.equal(restarted.service.disabledAt(path), false);
  for (const body of [{ path, disabled: 'yes' }, { path, disabled: true, name: 'x' }]) {
    assert.equal((await call('PATCH', '/api/workspaces', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await call('PATCH', '/api/workspaces', { path: join(f.root, 'x'), disabled: true })).status, 404);
  // Removing a registration without deleting is gone: 停用 replaces it.
  assert.equal((await call('DELETE', `/api/workspaces?path=${q(path)}`)).status, 405);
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

test('project candidates come from projects list; a refused or failed list is unavailable', async t => {
  const f = await fixture(t);
  const { call } = await f.start();
  const ok = await call('GET', '/api/workspaces/projects?profile=default');
  assert.deepEqual(ok.body, { candidates: [{ name: 'alpha', description: 'the alpha line' }, { name: 'beta' }] });
  assert.deepEqual((await f.calls()).at(-1)?.argv, ['--profile', 'default', '--json', 'projects', 'list']);
  // AUTH-403: a key AIHub no longer accepts for the list.
  for (const mode of ['forbidden', 'down']) {
    await f.world(world => { world.projectsList = mode; });
    assert.deepEqual((await call('GET', '/api/workspaces/projects?profile=default')).body, { candidates: null, reason: 'unavailable' }, mode);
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

test('clearing a Cell\'s only workspace leaves the Cell unbound: its tables go first, then the section', async t => {
  const f = await fixture(t, { cells: [{ profile: 'default', state: 'serving' }, { profile: 'alpha', state: 'serving' }] });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  await addNew(call, path);
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha'], expectHash: hash });
  const current = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  await f.resetCalls();
  const cleared = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: [], expectHash: current });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual(cleared.body, { workspace: { path, name: 'proj', bindings: [] }, init: null, configHash: await hashOf(call) });
  const edits = (await f.calls()).map(row => row.argv).filter(argv => argv[3] === 'config' && argv[4] !== 'list');
  assert.deepEqual(edits.map(argv => argv.slice(4, 6)),
    [['unset', 'memory_policy.default.record'], ['unset', 'memory_policy.default.skip'], ['unset', `[workspace."${path}"]`]]);
  const world = JSON.parse(await readFile(join(f.base, 'tools', 'pf-state.json'), 'utf8'));
  assert.deepEqual(world.mappings.default, {});
});

test('a Cell whose config cannot be read is marked unreadable: its mappings are unknown, so deleting and binding refuse', async t => {
  const f = await fixture(t, { cells: [{ profile: 'default', state: 'serving' }, { profile: 'beta', state: 'degraded' }] });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  await addNew(call, path);
  await f.world(world => { world.configListFails = ['beta']; });
  const { body: index } = await call('GET', '/api/workspaces');
  assert.deepEqual(index.cells.map((cell: Record<string, unknown>) => [cell.profile, cell.configHash === null, cell.unreadable]),
    [['default', false, undefined], ['beta', true, true]]);
  const plan = (await call('GET', `/api/workspaces/delete?path=${q(path)}`)).body;
  assert.deepEqual(plan.blockers, ['无法读取 AIHub beta 的配置，无法确认它是否映射此目录。']);
  const refused = await call('POST', '/api/workspaces/delete', { path, confirmName: 'proj', expect: {} });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body.blockers, plan.blockers);
  assert.equal((await f.registry()).workspaces.length, 1);
  assert.ok(existsSync(path));
  const bind = await call('PUT', '/api/workspaces/binding', { path, profile: 'beta', projects: ['alpha'], expectHash: 'absent' });
  assert.equal(bind.status, 409);
  assert.equal(bind.body.error, '当前无法读取该 AIHub 的配置。');
  await f.world(world => { world.configListFails = []; });
  assert.deepEqual((await call('POST', '/api/workspaces/delete', { path, confirmName: 'proj', expect: {} })).body, { deleted: true, sessions: 0 });
  assert.equal(existsSync(path), false);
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
  // Unknown mappings hold a delete.
  assert.match((await call('GET', `/api/workspaces/delete?path=${q(path)}`)).body.blockers[0], /DAEMON-410.*无法确认此目录的映射/);
});


test('a project the Cell maps to another directory is refused up front, in the owner\'s words, on add and on binding', async t => {
  const f = await fixture(t, { cells: [{ profile: 'default', state: 'serving' }, { profile: 'alpha', state: 'serving' }] });
  const a = join(f.root, 'a');
  await mkdir(a);
  await f.world(value => { value.mappings = { default: { [a]: 'alpha,beta' } }; });
  await register(f.state, [a]);
  const { call } = await f.start();
  const b = join(f.root, 'b');
  await f.resetCalls();
  // Add: 422, nothing made or registered; another Cell may map the same project name.
  const added = await addNew(call, b, [{ profile: 'default', projects: ['alpha'] }, { profile: 'alpha', projects: ['alpha'] }]);
  assert.equal(added.status, 422, JSON.stringify(added.body));
  assert.equal(added.body.error, '项目 alpha 已绑定到工作空间 a（AIHub default）。\n未做任何更改。');
  assert.equal(existsSync(b), false);
  assert.deepEqual((await f.registry()).workspaces.map((row: { path: string }) => row.path), [a]);
  assert.equal((await f.calls()).some(row => row.argv.includes('set')), false);
  assert.equal((await addNew(call, b)).status, 200);
  // Binding: 409 naming the workspace, with the conflict for the client's one-step offer; nothing written.
  await f.resetCalls();
  const refused = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'default', projects: ['alpha', 'gamma'], expectHash: await hashOf(call) });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, { error: '项目 alpha 已绑定到工作空间 a（AIHub default）。',
    conflicts: [{ profile: 'default', project: 'alpha', path: a, name: 'a' }] });
  assert.equal((await f.calls()).some(row => row.argv.includes('set') || row.argv.includes('unset')), false);
  // A directory the workstation has not registered is named by its path.
  const loose = join(f.root, 'loose');
  await f.world(value => { value.mappings.alpha = { [loose]: 'beta' }; });
  const unregistered = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'alpha', projects: ['beta'], expectHash: await hashOf(call, 'alpha') });
  assert.equal(unregistered.body.error, `项目 beta 已绑定到工作空间 ${loose}（AIHub alpha）。`);
  assert.equal(unregistered.body.conflicts[0].name, null);
});

test('「从 A 解绑后绑到这里」 releases the project from A first (A keeps its other projects), then binds it here: two pf writes', async t => {
  const f = await fixture(t);
  const a = join(f.root, 'a');
  await mkdir(a);
  await f.world(value => {
    value.mappings = { default: { [a]: 'alpha,beta' } };
    value.policy = { default: { [a]: { default: ['record', 'skip'], alpha: ['record'] } } };
  });
  await register(f.state, [a]);
  const { call } = await f.start();
  const b = join(f.root, 'b');
  assert.equal((await addNew(call, b)).status, 200);
  const hash = await hashOf(call);
  await f.resetCalls();
  const moved = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'default', projects: ['alpha'], expectHash: hash, release: [a] });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(moved.body.workspace.bindings, [{ profile: 'default', projects: ['alpha'] }]);
  const edits = (await f.calls()).map(row => row.argv).filter(argv => argv[3] === 'config' && argv[4] !== 'list');
  assert.deepEqual(edits.map(argv => argv.slice(4, 7)), [
    ['unset', 'memory_policy.alpha.record', '--workspace'],
    ['set', `[workspace."${a}"]`, 'projects=beta'],
    ['set', `[workspace."${b}"]`, 'projects=alpha'],
  ]);
  assert.equal(edits[0].at(-1), hash);
  assert.equal(new Set(edits.map(argv => argv.at(-1))).size, 3);
  const after = await world(f);
  assert.deepEqual(after.mappings.default, { [a]: 'beta', [b]: 'alpha' });
  assert.deepEqual(after.policy.default[a], { default: ['record', 'skip'] });
  // A directory left with no project loses its mapping and its tables: the Cell may end up mapping only here.
  await f.resetCalls();
  const all = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'default', projects: ['alpha', 'beta'], expectHash: await hashOf(call), release: [a] });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.deepEqual(Object.keys((await world(f)).mappings.default), [b]);
  assert.deepEqual((await world(f)).policy.default[a], undefined);
  // A release naming a directory that no longer conflicts is a no-op: a retry after a lost answer is safe.
  const again = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'default', projects: ['alpha', 'beta'], expectHash: await hashOf(call), release: [a] });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  for (const release of [[], ['relative'], 'x']) {
    assert.equal((await call('PUT', '/api/workspaces/binding', { path: b, profile: 'default', projects: [], expectHash: 'absent', release })).status, 400);
  }
});

test('pf\'s own project-taken refusal (a mapping the service had not read) reads in the owner\'s words, on binding and on add', async t => {
  const f = await fixture(t);
  const a = join(f.root, 'a');
  await mkdir(a);
  await f.world(value => { value.mappings = { default: { [a]: 'alpha' } }; value.unlisted = { default: [a] }; });
  await register(f.state, [a]);
  const { call } = await f.start();
  const b = join(f.root, 'b');
  const added = await addNew(call, b, [{ profile: 'default', projects: ['alpha'] }]);
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.bindingErrors, [{ profile: 'default', error: '项目 alpha 已绑定到工作空间 a（AIHub default）。' }]);
  const bound = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'default', projects: ['alpha'], expectHash: await hashOf(call) });
  assert.equal(bound.status, 409);
  assert.deepEqual(bound.body, { error: '项目 alpha 已绑定到工作空间 a（AIHub default）。',
    conflicts: [{ profile: 'default', project: 'alpha', path: a, name: 'a' }] });
});

test('the owner\'s dead end is gone: B cannot take A\'s project, A gives it up (its Cell\'s last mapping), then B takes it', async t => {
  const f = await fixture(t, { cells: [{ profile: 'default', state: 'serving' }, { profile: 'public', state: 'serving' }] });
  const a = join(f.root, 'polyforge');
  await mkdir(a);
  await f.world(value => { value.mappings = { public: { [a]: 'alpha' } }; value.policy = { public: { [a]: { default: ['record', 'skip'] } } }; });
  await register(f.state, [a]);
  const { call } = await f.start();
  const b = join(f.root, 'newws');
  // The add says why at once and registers nothing (it used to answer 200 「已添加」 with the reason folded away).
  const added = await addNew(call, b, [{ profile: 'public', projects: ['alpha'] }]);
  assert.equal(added.status, 422);
  assert.match(added.body.error, /^项目 alpha 已绑定到工作空间 polyforge（AIHub public）。/);
  assert.equal((await addNew(call, b)).status, 200);
  // Two steps: clear A (the Cell's only mapping: allowed now, the Cell is unbound), then bind B.
  const cleared = await call('PUT', '/api/workspaces/binding', { path: a, profile: 'public', projects: [], expectHash: await hashOf(call, 'public') });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual((await world(f)).mappings.public, {});
  const bound = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'public', projects: ['alpha'], expectHash: await hashOf(call, 'public') });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  assert.deepEqual((await world(f)).mappings.public, { [b]: 'alpha' });
  // And A, holding nothing, can be deleted: the Cell keeps B.
  const plan = (await call('GET', `/api/workspaces/delete?path=${q(a)}`)).body;
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual((await call('POST', '/api/workspaces/delete', { path: a, confirmName: 'polyforge', expect: plan.expect })).body,
    { deleted: true, sessions: 0 });
});

test('deleting a workspace: name, plan and every blocker are checked before any write, and a refusal changes nothing', async t => {
  const f = await fixture(t, { cells: [{ profile: 'default', state: 'serving' }, { profile: 'alpha', state: 'serving' }] });
  const path = join(f.root, 'proj');
  const busy: string[] = [];
  const { call } = await f.start(undefined, { busy: () => busy, sessions: dir => dir === path ? 3 : 0 });
  await addNew(call, path);
  for (const profile of ['default', 'alpha']) {
    const projects = profile === 'default' ? ['alpha', 'beta'] : ['alpha'];
    assert.equal((await call('PUT', '/api/workspaces/binding', { path, profile, projects, expectHash: await hashOf(call, profile) })).status, 200);
  }
  await mkdir(join(path, 'capsules', 'alpha-1', 'artifacts'), { recursive: true });
  await writeFile(join(path, 'capsules', 'alpha-1', 'capsule.json'), '{}');
  const preview = await call('GET', `/api/workspaces/delete?path=${q(path)}`);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body, { path, name: 'proj',
    bindings: [{ profile: 'default', projects: ['alpha', 'beta'] }, { profile: 'alpha', projects: ['alpha'] }],
    expect: { default: await hashOf(call, 'default'), alpha: await hashOf(call, 'alpha') }, sessions: 3, capsules: 1, blockers: [] });

  // Each blocker in turn: a local work item on a mapped project, a live capsule, a running session, an invalid Cell.
  await mkdir(join(path, 'capsules', 'beta-2', 'repos'), { recursive: true });
  busy.push('会话「修复」正在运行，请先停止。');
  await f.world(value => {
    value.jobs = { default: [{ work_item_id: 'wi_1', slug: 'beta#2', status: 'paused' }, { work_item_id: 'wi_2', slug: 'other#1', status: 'running' }] };
    value.cells.push({ profile: 'gamma', state: 'invalid' });
    value.opsStatusFails = ['alpha'];
  });
  await f.resetCalls();
  const blocked = await call('POST', '/api/workspaces/delete', { path, confirmName: 'proj', expect: preview.body.expect });
  assert.equal(blocked.status, 409);
  assert.deepEqual(blocked.body.blockers, [
    'AIHub gamma 当前不可用（invalid），无法确认它是否映射此目录。',
    'AIHub default 有在途工单 beta#2，请先处理或取消。',
    '无法读取 AIHub alpha 的本地工单（DAEMON-410: no daemon answers on /fixture/daemon.sock），暂不删除。',
    '有 1 个未精简的 capsule（beta-2），请先处理或取消对应工单，或运行 pf doctor --prune-capsules。',
    '会话「修复」正在运行，请先停止。',
  ]);
  assert.equal(blocked.body.error, blocked.body.blockers.join('\n'));
  assert.equal((await f.calls()).some(row => row.argv.includes('set') || row.argv.includes('unset')), false);
  assert.ok(existsSync(path));
  assert.equal((await f.registry()).workspaces[0].disabled, undefined);
  // The name must match, and the request names its parts.
  assert.equal((await call('POST', '/api/workspaces/delete', { path, confirmName: 'Proj', expect: {} })).body.error, '输入的名称与工作空间名称不一致，未删除。');
  for (const body of [{ path, confirmName: 'proj' }, { path, confirmName: 'proj', expect: { default: 'nothex' } }, { path, confirmName: 1, expect: {} }]) {
    assert.equal((await call('POST', '/api/workspaces/delete', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await call('POST', '/api/workspaces/delete', { path: join(f.root, 'x'), confirmName: 'x', expect: {} })).status, 404);
  assert.equal((await call('GET', '/api/workspaces/delete')).status, 400);

  // A Cell file changed since the confirmation read it: nothing is written.
  busy.length = 0;
  await rm(join(path, 'capsules', 'beta-2'), { recursive: true });
  await f.world(value => { value.jobs = {}; value.cells.pop(); value.opsStatusFails = []; });
  const stale = await call('POST', '/api/workspaces/delete', { path, confirmName: 'proj', expect: { ...preview.body.expect, alpha: 'f'.repeat(64) } });
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.body, { error: 'AIHub alpha 的配置已变，请刷新后重试。', code: 'CORE-409' });
  assert.equal((await world(f)).mappings.alpha[path], 'alpha');
});

test('deleting a workspace unmaps it in every Cell (tables first, one CAS chain each), removes the folder, then the registration; its sessions stay read-only', async t => {
  const f = await fixture(t, { cells: [{ profile: 'default', state: 'serving' }, { profile: 'alpha', state: 'serving' }] });
  const path = join(f.root, 'proj');
  const other = join(f.root, 'other');
  const { call, service } = await f.start(undefined, { busy: () => [], sessions: () => 2 });
  for (const dir of [path, other]) await addNew(call, dir);
  assert.equal((await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha'], expectHash: await hashOf(call) })).status, 200);
  assert.equal((await call('PUT', '/api/workspaces/binding', { path: other, profile: 'default', projects: ['beta'], expectHash: await hashOf(call) })).status, 200);
  assert.equal((await call('PUT', '/api/workspaces/binding', { path, profile: 'alpha', projects: ['beta'], expectHash: await hashOf(call, 'alpha') })).status, 200);
  await writeFile(join(path, 'notes.txt'), 'x');
  await symlink(f.outside, join(path, 'link'));
  await writeFile(join(f.outside, 'kept.txt'), 'kept');
  const { expect } = (await call('GET', `/api/workspaces/delete?path=${q(path)}`)).body;
  await f.resetCalls();
  const done = await call('POST', '/api/workspaces/delete', { path, confirmName: 'proj', expect });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body, { deleted: true, sessions: 2 });
  const edits = (await f.calls()).map(row => row.argv).filter(argv => argv[3] === 'config' && argv[4] !== 'list');
  assert.deepEqual(edits.map(argv => [argv[1], ...argv.slice(4, 6)]), [
    ['default', 'unset', 'memory_policy.default.record'], ['default', 'unset', 'memory_policy.default.skip'],
    ['default', 'unset', `[workspace."${path}"]`],
    ['alpha', 'unset', 'memory_policy.default.record'], ['alpha', 'unset', 'memory_policy.default.skip'],
    ['alpha', 'unset', `[workspace."${path}"]`],
  ]);
  assert.equal(edits[0].at(-1), expect.default);
  assert.equal(edits[3].at(-1), expect.alpha);
  const after = await world(f);
  assert.deepEqual(after.mappings, { default: { [other]: 'beta' }, alpha: {} });
  assert.equal(existsSync(path), false);
  // The symlink went, never what it pointed at.
  assert.ok(existsSync(join(f.outside, 'kept.txt')));
  assert.deepEqual(await f.registry(), { version: 1,
    workspaces: [{ path: other, name: 'other', addedAt: '2026-11-30T10:00:00.000Z' }],
    deleted: [{ path, name: 'proj', deletedAt: '2026-11-30T10:00:00.000Z' }] });
  assert.equal(service.workspaceOf(join(path, 'src')), undefined);
  assert.equal(service.deletedAt(join(path, 'src')), 'proj');
  assert.equal(service.deletedAt(join(other, 'src')), undefined);
  assert.deepEqual((await call('GET', '/api/workspaces')).body.workspaces.map((row: { path: string }) => row.path), [other]);
  // The deleted names survive a restart; adding the folder again hands its sessions to the new workspace.
  const restarted = await f.start();
  assert.equal(restarted.service.deletedAt(path), 'proj');
  assert.equal((await addNew(restarted.call, path)).status, 200);
  assert.equal(restarted.service.deletedAt(path), undefined);
  assert.equal((await f.registry()).deleted, undefined);
});

test('a delete pf refuses half way stops with the workspace disabled and registered; deleting again skips the Cells already unmapped', async t => {
  const f = await fixture(t, { cells: [{ profile: 'default', state: 'serving' }, { profile: 'alpha', state: 'serving' }] });
  const path = join(f.root, 'proj');
  const { call, service } = await f.start();
  await addNew(call, path);
  for (const profile of ['default', 'alpha']) {
    assert.equal((await call('PUT', '/api/workspaces/binding', { path, profile, projects: ['alpha'], expectHash: await hashOf(call, profile) })).status, 200);
  }
  // alpha's daemon holds work: pf refuses taking that Cell's last mapping (DAEMON-409), after default was unmapped.
  await f.world(value => { value.heldWork = ['alpha']; });
  const first = await call('POST', '/api/workspaces/delete', { path, confirmName: 'proj', expect: (await call('GET', `/api/workspaces/delete?path=${q(path)}`)).body.expect });
  assert.equal(first.status, 409);
  assert.equal(first.body.code, 'DAEMON-409');
  assert.equal(first.body.source, 'pf');
  assert.match(first.body.error, /holds work[\s\S]*\n工作空间已停用并保留登记，处理后可重新删除。$/);
  assert.ok(existsSync(path));
  assert.equal((await f.registry()).workspaces[0].disabled, true);
  assert.equal(service.disabledAt(path), true);
  assert.deepEqual(Object.keys((await world(f)).mappings.default), []);
  await f.world(value => { value.heldWork = []; });
  const plan = (await call('GET', `/api/workspaces/delete?path=${q(path)}`)).body;
  assert.deepEqual(plan.bindings, [{ profile: 'alpha', projects: ['alpha'] }]);
  await f.resetCalls();
  assert.deepEqual((await call('POST', '/api/workspaces/delete', { path, confirmName: 'proj', expect: plan.expect })).body, { deleted: true, sessions: 0 });
  assert.equal((await f.calls()).some(row => row.argv[1] === 'default' && row.argv.includes('unset')), false);
  assert.equal(existsSync(path), false);
  // A folder already gone (a retry after the registry write failed) is no blocker.
  assert.equal((await addNew(call, join(f.root, 'gone'))).status, 200);
  await rm(join(f.root, 'gone'), { recursive: true });
  assert.deepEqual((await call('GET', `/api/workspaces/delete?path=${q(join(f.root, 'gone'))}`)).body.blockers, []);
});

test('a session that starts while the delete reads pf stops it: the workspace is enabled again and nothing is unmapped', async t => {
  const f = await fixture(t);
  const path = join(f.root, 'proj');
  let reads = 0;
  // The plan sees the folder idle; the check after disabling sees a session that started meanwhile.
  const { call } = await f.start(undefined, { busy: () => reads++ ? ['会话「新会话」正在运行，请先停止。'] : [], sessions: () => 1 });
  await addNew(call, path);
  assert.equal((await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha'], expectHash: await hashOf(call) })).status, 200);
  const expect = { default: await hashOf(call) };
  await f.resetCalls();
  const refused = await call('POST', '/api/workspaces/delete', { path, confirmName: 'proj', expect });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body.blockers, ['会话「新会话」正在运行，请先停止。']);
  assert.equal((await f.registry()).workspaces[0].disabled, undefined);
  assert.equal((await f.calls()).some(row => row.argv.includes('unset')), false);
  assert.ok(existsSync(path));
});
