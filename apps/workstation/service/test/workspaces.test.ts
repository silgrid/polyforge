// carries: apps/workstation/service/workspaces.ts apps/workstation/service/cells.ts apps/workstation/service/station-pf.ts apps/workstation/service/workspace-index.ts packages/shared/src/workspaces.ts apps/workstation/service/test/station-fake.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { HostSet, withEnv } from '@polyforge/pf-core/config';
import { HttpError, json } from '../http.ts';
import type { WorkspaceActivity } from '../workspace-index.ts';
import { createWorkspaces } from '../workspaces.ts';
import { fakeStation, ok, refuse } from './station-fake.ts';

type Reply = { status: number; body: Record<string, any> };
/** A Cell of the fixture: as its file says, or degraded (the registry says so), or invalid (its file does not parse). */
type CellSpec = { state?: 'degraded' | 'invalid'; executionDisabled?: string };
/** [memory_policy."<path>".<entry>] tables: path → entry → the lists it declares. */
type Policy = Record<string, Record<string, readonly ('record' | 'skip')[]>>;
/**
 * The station's answers a test steers: the AIHub's projects (`projects`), its project list refused (`projectsList`),
 * each Cell's local jobs (`jobs`) or its status refused (`statusFails`), the station's check of a mapping write refusing
 * it (`checkFails`: every Cell or these) or refusing a Cell's last mapping while it holds work (`heldWork`), and a hook
 * run on each project read (`onProjectRead`: a mapping written after the service read the Cell).
 */
type World = {
  projects: string[]; projectsList?: 'forbidden'; jobs?: Record<string, unknown[]>; statusFails?: string[]; checkFails?: true | string[];
  heldWork?: string[]; onProjectRead?: () => void;
};

/**
 * The workspace registry over the in-process station (test/station-fake.ts): the Cell files are real and pf's own
 * config list, config set|unset and init read and write them, so pf judges each write (the CAS hash, a memory_policy
 * table needing its mapping, a project mapped to one workspace per Cell). The station answers the registry, each Cell's
 * status, the check of a mapping write and the reload after one; its AIHub answers the project reads.
 */
async function fixture(t: TestContext, cells: Record<string, CellSpec> = { default: {} }) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pf-workspaces-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'workspace');
  const state = join(base, 'state');
  const outside = join(base, 'outside');
  for (const dir of [root, state, outside]) await mkdir(dir, { mode: 0o700 });
  // Each Cell its own AIHub (pf refuses two Cells on one server).
  const serverOf = (profile: string) => `http://${profile}.hub.invalid:1`;
  const station = fakeStation({ root: join(base, 'station'), cells: Object.fromEntries(Object.keys(cells).map(profile => [profile, { server: serverOf(profile) }])) });
  const fileOf = (profile: string) => join(station.configDir, profile === 'default' ? 'cli.toml' : `cli-${profile}.toml`);
  /** Writes a file pf refuses to parse: the registry lists the Cell invalid, its config list refuses. */
  const breakCell = (profile: string) => writeFileSync(fileOf(profile), 'server = [unterminated\n', { mode: 0o600 });
  for (const [profile, spec] of Object.entries(cells)) {
    if (spec.state === 'invalid') breakCell(profile);
    if (spec.state === 'degraded' || spec.executionDisabled) {
      station.patch(profile, { ...spec.state === 'degraded' ? { state: 'degraded' } : {}, ...spec.executionDisabled ? { execution_disabled: spec.executionDisabled } : {} });
    }
  }
  const world: World = { projects: ['alpha', 'beta'] };
  station.hub('GET', '/api/v1/projects/{name}', req => {
    world.onProjectRead?.();
    const name = decodeURIComponent(req.path.split('/').at(-1)!);
    return world.projects.includes(name) ? ok({ id: `prj_${name}`, name, status: 'active', members: [] }) : refuse('CORE-404', `project ${name} not found`);
  });
  station.hub('GET', '/api/v1/projects', () => world.projectsList === 'forbidden' ? refuse('AUTH-403', 'admin role required') : ok({ items: [
    { id: 'prj_a', name: 'alpha', description: 'the alpha line', status: 'active', members: [{ user_id: 'usr_m', role: 'writer' }] },
    { id: 'prj_b', name: 'beta', description: '', status: 'active', members: [] },
    { id: 'prj_g', name: 'gamma', status: 'deactivated', members: [] },
  ], total: 3 }));
  station.route('GET', '/status', req => world.statusFails?.includes(req.profile) ? refuse('DAEMON-410', 'no daemon answers on /fixture/daemon.sock')
    : ok({ machine_id: 'fixture', auto: true, workspaces: [], shutting_down: false, jobs: world.jobs?.[req.profile] ?? null,
      queue: { pending: 0, running: 0, max_concurrent: 2 } }), 'cell');
  station.route('POST', '/config/check', req => {
    if (world.checkFails === true || world.checkFails?.includes(req.profile)) return refuse('CORE-400', 'nested mapping refused by fixture');
    if (!(req.json()?.mapping ?? []).length && world.heldWork?.includes(req.profile)) {
      return refuse('DAEMON-409', 'refusing the mapping change: it removes this Cell\'s last workspace while the Cell holds work (job wi_held (running)) — wait for it or cancel it; nothing was applied');
    }
    return ok({});
  }, 'cell');
  const clock = { now: Date.parse('2026-11-30T10:00:00Z') };
  const servers: ReturnType<typeof createServer>[] = [];
  t.after(() => { for (const server of servers) server.close(); });

  async function start(host?: string | null, activity?: WorkspaceActivity, nativeInstall?: string) {
    const service = createWorkspaces({ pf: station.pf, root, state, host, activity, nativeInstall, now: () => clock.now });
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
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json', origin: 'http://station.test' }, body: JSON.stringify(body) }) });
      const reply: unknown = await response.json();
      assert.ok(typeof reply === 'object' && reply !== null);
      return { status: response.status, body: reply };
    }
    return { service, call };
  }

  /** The Cell's configuration as pf parses its file. */
  const config = (profile: string) => {
    const set = withEnv(station.env, () => HostSet.load(''));
    const cfg = profile === 'default' ? set.host : set.cells.find(cell => cell.profile === profile)?.cfg;
    assert.ok(cfg, `Cell ${profile} has a valid file`);
    return cfg;
  };
  const policyToml = (policy: Policy) => Object.entries(policy).flatMap(([path, entries]) => Object.entries(entries).map(([entry, lists]) =>
    `[memory_policy.${JSON.stringify(path)}.${entry}]\n${lists.map(list => `${list} = ["declared"]`).join('\n')}`)).join('\n\n');
  return {
    base, root, state, outside, clock, start, world, breakCell,
    registry: async () => JSON.parse(await readFile(join(state, 'workspaces.json'), 'utf8')),
    /** Rewrites a Cell's file: its mapped directories (path → projects; made when missing: pf maps only a directory) and memory_policy tables. */
    map(profile: string, workspaces: Record<string, readonly string[]>, policy: Policy = {}) {
      for (const path of Object.keys(workspaces)) mkdirSync(path, { recursive: true });
      station.cell(profile, { server: serverOf(profile), workspaces, toml: policyToml(policy) });
    },
    /** Removes a Cell's file. */
    drop(profile: string) { rmSync(fileOf(profile)); },
    /** Edits a Cell's file without changing what it says (a comment): its hash changes. */
    touch(profile: string) { appendFileSync(fileOf(profile), '# edited\n'); },
    text: (profile: string) => readFileSync(fileOf(profile), 'utf8'),
    /** The Cell's mapped directories as pf reads its file: path → projects. */
    mappings: (profile: string) => Object.fromEntries(config(profile).mapping.workspaces().map(path => [path, config(profile).mapping.projectsOf(path)])),
    /** The Cell's memory_policy tables as pf reads its file: path → the entries declared. */
    policy: (profile: string) => Object.fromEntries([...config(profile).memoryPolicy ?? []].map(([path, entries]) => [path, [...entries.keys()]])),
    /** The station requests since the last reset: `<Cell>|<METHOD> <path>[ <body>]`. */
    seen: () => [...station.seen],
    reset: () => station.reset(),
    /** The Cell registry reads since the last reset. */
    registryReads: () => station.seen.filter(line => line === '|GET /profiles').length,
    /** The Cell of each configuration write (and each init that wrote a memory_policy block): the reload asked after it. */
    writes: () => station.seen.filter(line => line.includes('|POST /config/reload')).map(line => line.split('|')[0]),
    /** Each mapping write as pf proposed it to the station before writing: [Cell, `<path>=<projects>`…]. */
    proposals: () => station.seen.filter(line => line.includes('|POST /config/check ')).map(line => [line.split('|')[0],
      ...(JSON.parse(line.slice(line.indexOf('{'))).mapping ?? []).map((row: { workspace: string; projects: string[] }) => `${row.workspace}=${row.projects.join(',')}`)]),
    /** The registry read refuses from now on (no engine answers it). */
    registryDown: () => station.route('GET', '/profiles', refuse('DAEMON-410', 'no daemon answers on /fixture/daemon.sock'), 'host'),
    station,
  };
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
const sorted = (lines: string[]) => [...lines].sort();

const registerPath = (call: Call_, path: string) => call('POST', '/api/workspaces/register', { path });
const deregisterPath = (call: Call_, path: string) => call('POST', '/api/workspaces/deregister', { path });

test('native register and deregister persist canonical paths and leave the workspace and Cell file intact', async t => {
  const f = await fixture(t);
  const { call } = await f.start(null, { busy: () => [], sessions: () => 2 }, join(f.base, 'install'));
  const path = join(f.outside, 'project');
  const alias = join(f.root, 'shortcut');
  f.map('default', { [path]: ['alpha'] }, { [path]: { default: ['record'] } });
  await mkdir(join(path, 'capsules', 'past', 'artifacts'), { recursive: true });
  await writeFile(join(path, 'capsules/past/artifacts/report.txt'), 'past report');
  await writeFile(join(path, 'tracked.txt'), 'keep this');
  await symlink(path, alias);
  const entries = await readdir(path);
  const cell = f.text('default');
  const before = await stat(path);
  assert.deepEqual(await registerPath(call, alias), { status: 200, body: {
    workspace: { path, name: 'project', bindings: [{ profile: 'default', projects: ['alpha'] }] },
  } });
  assert.equal((await registerPath(call, path)).status, 409);
  assert.equal((await deregisterPath(call, alias)).status, 404);
  assert.equal((await addNew(call, join(f.root, 'old-route'))).status, 404);
  assert.equal((await call('POST', '/api/workspaces/delete', { path })).status, 404);
  assert.deepEqual(await deregisterPath(call, path), { status: 200, body: { deregistered: true, sessions: 2 } });
  const restarted = await f.start(null, undefined, join(f.base, 'install'));
  assert.equal(restarted.service.deletedAt(path), 'project');
  const index = (await restarted.call('GET', '/api/workspaces')).body;
  assert.deepEqual(index.workspaces, []);
  assert.deepEqual(index.unregistered, [{ path, profile: 'default', projects: ['alpha'] }]);
  assert.equal((await stat(path)).ino, before.ino);
  assert.deepEqual(await readdir(path), entries);
  assert.equal(await readFile(join(path, 'tracked.txt'), 'utf8'), 'keep this');
  assert.equal(await readFile(join(path, 'capsules/past/artifacts/report.txt'), 'utf8'), 'past report');
  assert.equal(f.text('default'), cell);
  assert.deepEqual(f.writes(), []);
});

test('native workspace refusals leave in-use and protected directories and the registry intact', async t => {
  const f = await fixture(t);
  const install = join(f.outside, 'install');
  const path = join(f.root, 'project');
  const protectedDir = join(install, 'releases', 'fixture');
  const mapped = join(f.root, 'mapped', 'child');
  f.map('default', { [path]: ['alpha'], [mapped]: ['beta'] });
  await mkdir(protectedDir, { recursive: true });
  await writeFile(join(protectedDir, 'marker'), 'protected');
  await writeFile(join(path, 'marker'), 'in use');
  await symlink(install, join(f.root, 'install-link'));
  await register(f.state, [path, protectedDir]);
  let busy = true;
  const { call } = await f.start(null, { busy: p => busy && p === path ? ['fixture terminal open'] : [], sessions: () => 0 }, install);
  const saved = await f.registry();
  const cell = f.text('default');
  for (const dir of ['/', '/proc', '/sys', '/dev', f.state, install, f.outside, join(f.root, 'install-link')]) {
    assert.equal((await registerPath(call, dir)).status, 403, dir);
  }
  assert.equal((await deregisterPath(call, protectedDir)).status, 403);
  assert.equal((await registerPath(call, join(f.root, 'mapped'))).status, 409);
  await symlink(join(f.root, 'mapped'), join(f.outside, 'alias-mapped'));
  assert.equal((await registerPath(call, join(f.outside, 'alias-mapped'))).status, 409);
  await mkdir(join(path, 'child'));
  assert.equal((await registerPath(call, join(path, 'child'))).status, 409);
  assert.equal((await registerPath(call, 'relative/path')).status, 400);
  assert.equal((await registerPath(call, join(path, 'marker'))).status, 409);
  assert.equal((await registerPath(call, join(path, '..', 'missing'))).status, 409);
  const blocked = await deregisterPath(call, path);
  assert.equal(blocked.status, 409);
  assert.ok(blocked.body.blockers.includes('fixture terminal open'));
  busy = false;
  f.world.jobs = { default: [{ slug: 'alpha#1' }] };
  const job = await deregisterPath(call, path);
  assert.equal(job.status, 409);
  assert.match(job.body.blockers.join('\n'), /alpha#1/);
  f.world.jobs = undefined;
  f.world.statusFails = ['default'];
  const status = await deregisterPath(call, path);
  assert.equal(status.status, 409);
  assert.match(status.body.blockers.join('\n'), /无法读取.*本地工单/);
  f.world.statusFails = undefined;
  await mkdir(join(path, 'capsules/live/repos'), { recursive: true });
  const capsule = await deregisterPath(call, path);
  assert.equal(capsule.status, 409);
  assert.match(capsule.body.blockers.join('\n'), /capsule/);
  assert.deepEqual(await f.registry(), saved);
  assert.equal(f.text('default'), cell);
  assert.equal(await readFile(join(protectedDir, 'marker'), 'utf8'), 'protected');
  assert.equal(await readFile(join(path, 'marker'), 'utf8'), 'in use');
  assert.ok((await stat(join(path, 'capsules/live/repos'))).isDirectory());
  assert.deepEqual(f.writes(), []);
});

test('native registration fails closed on unreadable mappings and is unavailable on Kiri', async t => {
  const f = await fixture(t, { default: {}, broken: { state: 'invalid' } });
  const { call } = await f.start(null, undefined, join(f.base, 'install'));
  const path = join(f.outside, 'project');
  await mkdir(path);
  assert.equal((await registerPath(call, path)).status, 503);
  assert.equal(existsSync(join(f.state, 'workspaces.json')), false);
  const kiri = await f.start();
  assert.equal((await registerPath(kiri.call, path)).status, 404);
  assert.equal((await deregisterPath(kiri.call, path)).status, 404);
});

test('a new folder is made 0750, registered 0600 and gets the unmapped first init in that folder; the index names the host root', async t => {
  const f = await fixture(t);
  const { call } = await f.start('/srv/polyforge/workspace');
  const path = join(f.root, 'proj');
  const cellFile = f.text('default');
  const reply = await addNew(call, path);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body, {
    workspace: { path, name: 'proj', bindings: [] },
    init: [{ ok: true, profile: null, notesFile: 'AGENTS.md', memoryPolicy: 'unmapped' }],
  });
  assert.equal((await stat(path)).mode & 0o777, 0o750);
  assert.equal((await stat(join(f.state, 'workspaces.json'))).mode & 0o777, 0o600);
  assert.deepEqual(await f.registry(), { version: 1, workspaces: [{ path, name: 'proj', addedAt: '2026-11-30T10:00:00.000Z' }] });
  // The add's registry read (the Cell's config list reads its file), and init's: without --profile pf routes the folder
  // by the station's index. It laid the folder out and wrote no Cell file.
  assert.deepEqual(f.seen(), ['|GET /profiles', '|GET /profiles']);
  assert.ok(existsSync(join(path, 'AGENTS.md')) && existsSync(join(path, 'scratch')));
  assert.equal(f.text('default'), cellFile);
  const index = (await call('GET', '/api/workspaces')).body;
  assert.equal(index.root, f.root);
  assert.equal(index.hostRoot, '/srv/polyforge/workspace');
  // Without a host path (an older image or the Mac app) the index says so with null.
  assert.equal((await (await f.start()).call('GET', '/api/workspaces')).body.hostRoot, null);
});

test('Cells whose execution pf keeps closed still read: the index lists every Cell and their mappings', async t => {
  const noSource = 'execution closed for a reason this index does not judge';
  const f = await fixture(t, { default: {}, polyforge: { executionDisabled: noSource }, 'gmi-aihub': { executionDisabled: noSource } });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  assert.equal((await addNew(call, path)).status, 200);
  const index = await call('GET', '/api/workspaces');
  assert.equal(index.status, 200, JSON.stringify(index.body));
  assert.equal(index.body.unavailable, undefined);
  assert.deepEqual(index.body.cells.map((cell: { profile: string; state: string; unreadable?: true }) => [cell.profile, cell.state, cell.unreadable ?? false]),
    [['default', 'serving', false], ['gmi-aihub', 'serving', false], ['polyforge', 'serving', false]]);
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
  const f = await fixture(t, { default: {}, alpha: {}, beta: { state: 'degraded' }, gamma: { state: 'invalid' } });
  const path = join(f.root, 'shared');
  await mkdir(path);
  f.map('alpha', { [path]: ['x'] });
  f.map('beta', { [path]: ['y', 'z'] });
  const { call } = await f.start();
  const before = await call('GET', '/api/workspaces');
  assert.deepEqual(before.body.unregistered, [{ path, profile: 'alpha', projects: ['x'] }, { path, profile: 'beta', projects: ['y', 'z'] }]);
  assert.deepEqual(before.body.cells.map((cell: { profile: string; state: string }) => [cell.profile, cell.state]),
    [['default', 'serving'], ['alpha', 'serving'], ['beta', 'degraded'], ['gamma', 'invalid']]);
  assert.equal(before.body.cells[3].configHash, null);
  f.reset();
  const reply = await addExisting(call, path);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body.workspace.bindings, [{ profile: 'alpha', projects: ['x'] }, { profile: 'beta', projects: ['y', 'z'] }]);
  assert.deepEqual(reply.body.init.map((row: { profile: string; memoryPolicy: string }) => [row.profile, row.memoryPolicy]),
    [['alpha', 'inserted'], ['beta', 'inserted']]);
  // A fresh registry read, then one init per mapping Cell, each writing its own Cell's block (and asking its reload).
  assert.deepEqual(f.seen(), ['|GET /profiles', 'alpha|POST /config/reload {}', 'beta|POST /config/reload {}']);
  assert.deepEqual([f.policy('alpha'), f.policy('beta')], [{ [path]: ['default'] }, { [path]: ['default'] }]);
  assert.deepEqual((await call('GET', '/api/workspaces')).body.unregistered, []);
});

test('a malformed request, a bad name, a symlink, a taken or missing folder and nesting are refused without writing', async t => {
  const f = await fixture(t);
  const mapped = join(f.root, 'mapped');
  for (const dir of ['real', 'mapped', 'mapped/inner', 'existing', 'outer', 'outer/inner']) await mkdir(join(f.root, dir));
  await symlink(join(f.root, 'real'), join(f.root, 'link'));
  await writeFile(join(f.root, 'file.txt'), '');
  f.map('default', { [join(mapped, 'inner')]: ['alpha'] });
  // A workspace registered below the root's first level before this dialog existed still nests.
  await register(f.state, [join(f.root, 'outer', 'inner')]);
  const { call } = await f.start();
  const registered = join(f.root, 'registered');
  assert.equal((await addNew(call, registered)).status, 200);
  f.reset();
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
  // No init ran (it would lay a folder out) and no Cell file was written.
  for (const name of ['existing', 'mapped', 'outer', 'real']) assert.equal(existsSync(join(f.root, name, 'AGENTS.md')), false, name);
  assert.deepEqual(f.writes(), []);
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
  // beta's file does not parse (its config list refuses) while the registry still lists it degraded.
  const f = await fixture(t, { default: {}, gamma: { state: 'invalid' }, beta: { state: 'degraded' } });
  f.breakCell('beta');
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  f.reset();
  const refused = await addNew(call, path, [{ profile: 'default', projects: ['alpha', 'nope'] }, { profile: 'gamma', projects: ['alpha'] },
    { profile: 'beta', projects: ['alpha'] }]);
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.equal(refused.body.error, ['无法通过 AIHub default 读取项目 nope。', 'AIHub gamma 当前不可写。', '当前无法读取 AIHub beta 的配置。', '未做任何更改。'].join('\n'));
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(join(f.state, 'workspaces.json')), false);
  assert.deepEqual(f.writes(), []);
  assert.deepEqual(f.mappings('default'), {});
  // Bindings need pf: when it cannot be read nothing is made either.
  f.registryDown();
  const down = await addNew(call, path, [{ profile: 'default', projects: ['alpha'] }]);
  assert.equal(down.status, 503);
  assert.match(down.body.error, /DAEMON-410/);
  assert.equal(existsSync(path), false);
});

test('an add with bindings maps each Cell with the hash read just before, then initializes once per bound Cell', async t => {
  const f = await fixture(t, { default: {}, alpha: {} });
  // The Cell maps another directory already (another project: pf maps a project to one directory per Cell).
  const elsewhere = join(f.root, 'elsewhere');
  f.map('default', { [elsewhere]: ['gamma'] });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash as string;
  // The file changes after the page read it: the write carries the hash the add reads just before, so pf takes it.
  f.touch('default');
  f.reset();
  const reply = await addNew(call, path, [{ profile: 'default', projects: ['alpha', 'beta'] }]);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body, {
    workspace: { path, name: 'proj', bindings: [{ profile: 'default', projects: ['alpha', 'beta'] }] },
    init: [{ ok: true, profile: 'default', notesFile: 'AGENTS.md', memoryPolicy: 'inserted' }],
  });
  // A fresh read of the Cells, the project checks (in parallel), the mapping write (pf's check with the station, the
  // reload), the init's reload (it wrote the default memory_policy block), and the read for the answer.
  const seen = f.seen();
  assert.equal(seen.length, 7, JSON.stringify(seen));
  assert.equal(seen[0], '|GET /profiles');
  assert.deepEqual(sorted(seen.slice(1, 3)), ['default|GET /aihub/api/v1/projects/alpha', 'default|GET /aihub/api/v1/projects/beta']);
  assert.deepEqual(f.proposals(), [['default', `${elsewhere}=gamma`, `${path}=alpha,beta`]]);
  assert.deepEqual(seen.slice(4), ['default|POST /config/reload {}', 'default|POST /config/reload {}', '|GET /profiles']);
  assert.deepEqual(f.mappings('default'), { [elsewhere]: ['gamma'], [path]: ['alpha', 'beta'] });
  assert.deepEqual(f.policy('default'), { [path]: ['default'] });
  assert.notEqual(hash, await hashOf(call));
  assert.deepEqual((await call('GET', '/api/workspaces')).body.workspaces, [reply.body.workspace]);
});

test('a binding pf refuses lands in bindingErrors: the folder stays registered and the others are written', async t => {
  const f = await fixture(t, { default: {}, alpha: {} });
  f.world.checkFails = ['default'];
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
  assert.deepEqual([f.mappings('default'), f.mappings('alpha')], [{}, { [path]: ['beta'] }]);
  // Every binding refused: the unmapped first init still runs.
  f.world.checkFails = true;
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
  f.map('default', { [join(f.root, 'mapped')]: ['alpha'], [join(f.root, 'parent', 'child')]: ['beta'] });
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
  const f = await fixture(t);
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  // A directory stands where pf init writes the notes file: init refuses.
  await mkdir(join(path, 'AGENTS.md'), { recursive: true });
  const reply = await addExisting(call, path);
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.init, [{ ok: false, profile: null, error: `init: read ${join(path, 'AGENTS.md')}: is a directory` }]);
  assert.deepEqual((await call('GET', '/api/workspaces')).body.workspaces, [{ path, name: 'proj', bindings: [] }]);
  await rm(join(path, 'AGENTS.md'), { recursive: true });
  const retried = await call('POST', '/api/workspaces/init', { path, profile: null });
  assert.deepEqual(retried.body, { init: { ok: true, profile: null, notesFile: 'AGENTS.md', memoryPolicy: 'unmapped' } });
  assert.equal((await call('POST', '/api/workspaces/init', { path: join(f.root, 'other'), profile: null })).status, 404);
  assert.equal((await call('POST', '/api/workspaces/init', { path, profile: 'missing' })).status, 409);
  assert.equal((await call('POST', '/api/workspaces/init', { path, profile: 'Bad Name' })).status, 400);
});

test('binding checks every project, writes with the expected hash, then initializes; 422 and CORE-409 write nothing', async t => {
  const f = await fixture(t, { default: {}, gamma: { state: 'invalid' } });
  // The Cell maps another directory too, with a project of its own.
  const elsewhere = join(f.root, 'elsewhere');
  f.map('default', { [elsewhere]: ['gamma'] });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  assert.equal((await addNew(call, path)).status, 200);
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash as string;
  assert.match(hash, /^[a-f0-9]{64}$/);

  f.reset();
  const missing = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha', 'nope'], expectHash: hash });
  assert.equal(missing.status, 422);
  assert.deepEqual(missing.body.projects, [{ name: 'alpha', ok: true }, { name: 'nope', ok: false }]);
  assert.deepEqual([f.proposals(), f.writes()], [[], []]);

  const stale = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha'], expectHash: 'f'.repeat(64) });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'CORE-409');
  assert.equal(stale.body.source, 'pf');
  assert.match(stale.body.error, /changed since it was read/);
  assert.deepEqual(f.writes(), []);
  assert.deepEqual((await call('GET', '/api/workspaces')).body.workspaces[0].bindings, []);

  f.reset();
  const bound = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha', 'beta'], expectHash: hash });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  assert.deepEqual(bound.body, {
    workspace: { path, name: 'proj', bindings: [{ profile: 'default', projects: ['alpha', 'beta'] }] },
    init: { ok: true, profile: 'default', notesFile: 'AGENTS.md', memoryPolicy: 'inserted' },
    configHash: bound.body.configHash,
  });
  // A fresh registry read, the project checks (in parallel), the write with the page's hash (pf's check with the
  // station, the reload), the init's reload, and the read for the answer.
  const seen = f.seen();
  assert.deepEqual(sorted(seen.slice(1, 3)), ['default|GET /aihub/api/v1/projects/alpha', 'default|GET /aihub/api/v1/projects/beta']);
  assert.deepEqual([...seen.slice(0, 1), ...seen.slice(4)],
    ['|GET /profiles', 'default|POST /config/reload {}', 'default|POST /config/reload {}', '|GET /profiles']);
  assert.deepEqual(f.proposals(), [['default', `${elsewhere}=gamma`, `${path}=alpha,beta`]]);
  assert.deepEqual(f.policy('default'), { [path]: ['default'] });

  const index = (await call('GET', '/api/workspaces')).body;
  const next = index.cells[0].configHash as string;
  assert.notEqual(next, hash);
  // The answer carried the hash after the write and the init: the next write's expectHash.
  assert.equal(bound.body.configHash, next);
  f.reset();
  // init wrote [memory_policy."<path>".default]; pf refuses a file that keeps it without the mapping, so clearing
  // removes the table list by list (each a CAS on the hash the previous write left) before the section: three writes,
  // the last one the mapping's.
  const cleared = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: [], expectHash: next });
  assert.deepEqual(cleared.body, { workspace: { path, name: 'proj', bindings: [] }, init: null, configHash: await hashOf(call) });
  assert.deepEqual(f.writes(), ['default', 'default', 'default']);
  assert.deepEqual(f.proposals(), [['default', `${elsewhere}=gamma`]]);
  assert.deepEqual(f.policy('default'), {});
  assert.deepEqual(f.mappings('default'), { [elsewhere]: ['gamma'] });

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
  f.reset();
  const disabled = await call('PATCH', '/api/workspaces', { path, disabled: true });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  assert.deepEqual(disabled.body.workspaces, [{ path, name: 'proj', bindings: [{ profile: 'default', projects: ['alpha'] }], disabled: true }]);
  assert.equal((await f.registry()).workspaces[0].disabled, true);
  // No pf write, and the folder stays; its sessions still group under it and its pairs are still read.
  assert.deepEqual(f.writes(), []);
  assert.deepEqual(f.mappings('default'), { [path]: ['alpha'] });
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
  const listed = await call('GET', '/api/workspaces/projects?profile=default');
  assert.deepEqual(listed.body, { candidates: [{ name: 'alpha', description: 'the alpha line' }, { name: 'beta' }] });
  assert.equal(f.seen().at(-1), 'default|GET /aihub/api/v1/projects');
  // AUTH-403: a key AIHub no longer accepts for the list.
  f.world.projectsList = 'forbidden';
  assert.deepEqual((await call('GET', '/api/workspaces/projects?profile=default')).body, { candidates: null, reason: 'unavailable' });
  // No engine runs: the list refuses DAEMON-410.
  f.world.projectsList = undefined;
  f.station.down();
  assert.deepEqual((await call('GET', '/api/workspaces/projects?profile=default')).body, { candidates: null, reason: 'unavailable' });
  f.station.up();
  for (const query of ['', '?profile=', '?profile=Bad', '?profile=a&profile=b', '?profile=a&x=1']) {
    assert.equal((await call('GET', `/api/workspaces/projects${query}`)).status, 400, query);
  }
});

test('narrowing the projects drops the memory_policy tables of the dropped projects first', async t => {
  const f = await fixture(t);
  const path = join(f.root, 'proj');
  await mkdir(path);
  f.map('default', { [path]: ['alpha', 'beta'] }, { [path]: { default: ['record', 'skip'], beta: ['record'] } });
  const { call } = await f.start();
  assert.equal((await addExisting(call, path)).status, 200);
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  f.reset();
  const narrowed = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha'], expectHash: hash });
  assert.equal(narrowed.status, 200, JSON.stringify(narrowed.body));
  assert.deepEqual(narrowed.body.workspace.bindings, [{ profile: 'default', projects: ['alpha'] }]);
  assert.deepEqual(narrowed.body.init, { ok: true, profile: 'default', notesFile: 'AGENTS.md', memoryPolicy: 'unchanged' });
  // Two writes: beta's table (its one list), then the mapping; init found the default block in place.
  assert.deepEqual(f.writes(), ['default', 'default']);
  assert.deepEqual(f.proposals(), [['default', `${path}=alpha`]]);
  assert.deepEqual(f.policy('default'), { [path]: ['default'] });
  assert.deepEqual(f.mappings('default'), { [path]: ['alpha'] });
});

test('clearing a Cell\'s only workspace leaves the Cell unbound: its tables go first, then the section', async t => {
  const f = await fixture(t, { default: {}, alpha: {} });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  await addNew(call, path);
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha'], expectHash: hash });
  const current = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  f.reset();
  const cleared = await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: [], expectHash: current });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual(cleared.body, { workspace: { path, name: 'proj', bindings: [] }, init: null, configHash: await hashOf(call) });
  // The default block list by list, then the section: the Cell maps nothing (pf notes it is unbound).
  assert.deepEqual(f.writes(), ['default', 'default', 'default']);
  assert.deepEqual(f.proposals(), [['default']]);
  assert.deepEqual([f.mappings('default'), f.policy('default')], [{}, {}]);
});

test('a Cell whose config cannot be read is marked unreadable: its mappings are unknown, so deleting and binding refuse', async t => {
  const f = await fixture(t, { default: {}, beta: { state: 'degraded' } });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  await addNew(call, path);
  f.breakCell('beta');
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
  f.map('beta', {});
  assert.deepEqual((await call('POST', '/api/workspaces/delete', { path, confirmName: 'proj', expect: {} })).body, { deleted: true, sessions: 0 });
  assert.equal(existsSync(path), false);
});

test('the index is shared for 10 s, re-read after own pf writes, and degrades when pf cannot be read', async t => {
  const f = await fixture(t);
  const { call, service } = await f.start();
  const path = join(f.root, 'proj');
  await addNew(call, path);
  f.reset();
  await call('GET', '/api/workspaces');
  await call('GET', '/api/workspaces');
  assert.equal(f.registryReads(), 1);
  f.clock.now += 10_000;
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  assert.equal(f.registryReads(), 2);
  await call('PUT', '/api/workspaces/binding', { path, profile: 'default', projects: ['alpha', 'beta'], expectHash: hash });
  assert.deepEqual(await service.scope.pairs(path), [
    { workspace: path, profile: 'default', project: 'alpha' }, { workspace: path, profile: 'default', project: 'beta' }]);
  assert.deepEqual(await service.scope.pairs(), await service.scope.pairs(path));
  await assert.rejects(service.scope.pairs(join(f.root, 'unregistered')), (error: HttpError) => error.status === 404);
  assert.equal(service.workspaceOf(join(path, 'src')), path);
  assert.equal(service.workspaceOf(f.root), undefined);

  f.registryDown();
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
  const f = await fixture(t, { default: {}, alpha: {} });
  const a = join(f.root, 'a');
  await mkdir(a);
  f.map('default', { [a]: ['alpha', 'beta'] });
  await register(f.state, [a]);
  const { call } = await f.start();
  const b = join(f.root, 'b');
  f.reset();
  // Add: 422, nothing made or registered; another Cell may map the same project name.
  const added = await addNew(call, b, [{ profile: 'default', projects: ['alpha'] }, { profile: 'alpha', projects: ['alpha'] }]);
  assert.equal(added.status, 422, JSON.stringify(added.body));
  assert.equal(added.body.error, '项目 alpha 已绑定到工作空间 a（AIHub default）。\n未做任何更改。');
  assert.equal(existsSync(b), false);
  assert.deepEqual((await f.registry()).workspaces.map((row: { path: string }) => row.path), [a]);
  assert.deepEqual(f.writes(), []);
  assert.equal((await addNew(call, b)).status, 200);
  // Binding: 409 naming the workspace, with the conflict for the client's one-step offer; nothing written.
  f.reset();
  const refused = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'default', projects: ['alpha', 'gamma'], expectHash: await hashOf(call) });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, { error: '项目 alpha 已绑定到工作空间 a（AIHub default）。',
    conflicts: [{ profile: 'default', project: 'alpha', path: a, name: 'a' }] });
  assert.deepEqual(f.writes(), []);
  // A directory the workstation has not registered is named by its path.
  const loose = join(f.root, 'loose');
  f.map('alpha', { [loose]: ['beta'] });
  const unregistered = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'alpha', projects: ['beta'], expectHash: await hashOf(call, 'alpha') });
  assert.equal(unregistered.body.error, `项目 beta 已绑定到工作空间 ${loose}（AIHub alpha）。`);
  assert.equal(unregistered.body.conflicts[0].name, null);
});

test('「从 A 解绑后绑到这里」 releases the project from A first (A keeps its other projects), then binds it here: two pf writes', async t => {
  const f = await fixture(t);
  const a = join(f.root, 'a');
  await mkdir(a);
  f.map('default', { [a]: ['alpha', 'beta'] }, { [a]: { default: ['record', 'skip'], alpha: ['record'] } });
  await register(f.state, [a]);
  const { call } = await f.start();
  const b = join(f.root, 'b');
  assert.equal((await addNew(call, b)).status, 200);
  const hash = await hashOf(call);
  f.reset();
  const moved = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'default', projects: ['alpha'], expectHash: hash, release: [a] });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(moved.body.workspace.bindings, [{ profile: 'default', projects: ['alpha'] }]);
  // A's alpha table first (a CAS on the page's hash), then A keeps beta, then B takes alpha — each write on the hash
  // the previous one left — and B's init writes its default block.
  assert.deepEqual(f.proposals(), [['default', `${a}=beta`], ['default', `${a}=beta`, `${b}=alpha`]]);
  assert.deepEqual(f.writes(), ['default', 'default', 'default', 'default']);
  assert.deepEqual(f.mappings('default'), { [a]: ['beta'], [b]: ['alpha'] });
  assert.deepEqual(f.policy('default'), { [a]: ['default'], [b]: ['default'] });
  // A directory left with no project loses its mapping and its tables: the Cell may end up mapping only here.
  f.reset();
  const all = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'default', projects: ['alpha', 'beta'], expectHash: await hashOf(call), release: [a] });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.deepEqual(f.mappings('default'), { [b]: ['alpha', 'beta'] });
  assert.deepEqual(f.policy('default'), { [b]: ['default'] });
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
  await register(f.state, [a]);
  // A maps alpha only once the service has read the Cell and checks the project: pf finds it when it writes.
  const mapLater = () => { f.world.onProjectRead = () => { f.world.onProjectRead = undefined; f.map('default', { [a]: ['alpha'] }); }; };
  mapLater();
  const { call } = await f.start();
  const b = join(f.root, 'b');
  const added = await addNew(call, b, [{ profile: 'default', projects: ['alpha'] }]);
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.bindingErrors, [{ profile: 'default', error: '项目 alpha 已绑定到工作空间 a（AIHub default）。' }]);
  f.map('default', {});
  f.clock.now += 10_000;
  const hash = await hashOf(call);
  mapLater();
  const bound = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'default', projects: ['alpha'], expectHash: hash });
  assert.equal(bound.status, 409);
  assert.deepEqual(bound.body, { error: '项目 alpha 已绑定到工作空间 a（AIHub default）。',
    conflicts: [{ profile: 'default', project: 'alpha', path: a, name: 'a' }] });
  assert.deepEqual(f.mappings('default'), { [a]: ['alpha'] });
});

test('the owner\'s dead end is gone: B cannot take A\'s project, A gives it up (its Cell\'s last mapping), then B takes it', async t => {
  const f = await fixture(t, { default: {}, public: {} });
  const a = join(f.root, 'polyforge');
  await mkdir(a);
  f.map('public', { [a]: ['alpha'] }, { [a]: { default: ['record', 'skip'] } });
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
  assert.deepEqual([f.mappings('public'), f.policy('public')], [{}, {}]);
  const bound = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'public', projects: ['alpha'], expectHash: await hashOf(call, 'public') });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  assert.deepEqual(f.mappings('public'), { [b]: ['alpha'] });
  // And A, holding nothing, can be deleted: the Cell keeps B.
  const plan = (await call('GET', `/api/workspaces/delete?path=${q(a)}`)).body;
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual((await call('POST', '/api/workspaces/delete', { path: a, confirmName: 'polyforge', expect: plan.expect })).body,
    { deleted: true, sessions: 0 });
  assert.deepEqual(f.mappings('public'), { [b]: ['alpha'] });
});

test('deleting a workspace: name, plan and every blocker are checked before any write, and a refusal changes nothing', async t => {
  const f = await fixture(t, { default: {}, alpha: {} });
  const path = join(f.root, 'proj');
  const busy: string[] = [];
  const { call } = await f.start(undefined, { busy: () => busy, sessions: dir => dir === path ? 3 : 0 });
  await addNew(call, path);
  f.world.projects.push('gamma');
  // Two Cells map one directory only with disjoint projects (pf refuses a project of a directory in two Cells).
  for (const profile of ['default', 'alpha']) {
    const projects = profile === 'default' ? ['alpha', 'beta'] : ['gamma'];
    assert.equal((await call('PUT', '/api/workspaces/binding', { path, profile, projects, expectHash: await hashOf(call, profile) })).status, 200);
  }
  await mkdir(join(path, 'capsules', 'alpha-1', 'artifacts'), { recursive: true });
  await writeFile(join(path, 'capsules', 'alpha-1', 'capsule.json'), '{}');
  const preview = await call('GET', `/api/workspaces/delete?path=${q(path)}`);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body, { path, name: 'proj',
    bindings: [{ profile: 'default', projects: ['alpha', 'beta'] }, { profile: 'alpha', projects: ['gamma'] }],
    expect: { default: await hashOf(call, 'default'), alpha: await hashOf(call, 'alpha') }, sessions: 3, capsules: 1, blockers: [] });

  // Each blocker in turn: a local work item on a mapped project, a live capsule, a running session, an invalid Cell.
  await mkdir(join(path, 'capsules', 'beta-2', 'repos'), { recursive: true });
  busy.push('会话「修复」正在运行，请先停止。');
  f.world.jobs = { default: [{ work_item_id: 'wi_1', slug: 'beta#2', status: 'paused' }, { work_item_id: 'wi_2', slug: 'other#1', status: 'running' }] };
  f.breakCell('gamma');
  f.world.statusFails = ['alpha'];
  f.reset();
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
  assert.deepEqual(f.writes(), []);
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
  f.world.jobs = {};
  f.drop('gamma');
  f.world.statusFails = [];
  const stale = await call('POST', '/api/workspaces/delete', { path, confirmName: 'proj', expect: { ...preview.body.expect, alpha: 'f'.repeat(64) } });
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.body, { error: 'AIHub alpha 的配置已变，请刷新后重试。', code: 'CORE-409' });
  assert.deepEqual(f.writes(), []);
  assert.deepEqual(f.mappings('alpha'), { [path]: ['gamma'] });
});

test('deleting a workspace unmaps it in every Cell (tables first, one CAS chain each), removes the folder, then the registration; its sessions stay read-only', async t => {
  const f = await fixture(t, { default: {}, alpha: {} });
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
  f.reset();
  const done = await call('POST', '/api/workspaces/delete', { path, confirmName: 'proj', expect });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body, { deleted: true, sessions: 2 });
  // Per Cell: the default block list by list (the first write on the confirmed hash), then the section.
  assert.deepEqual(f.writes(), ['default', 'default', 'default', 'alpha', 'alpha', 'alpha']);
  assert.deepEqual(f.proposals(), [['default', `${other}=beta`], ['alpha']]);
  assert.deepEqual([f.mappings('default'), f.mappings('alpha')], [{ [other]: ['beta'] }, {}]);
  assert.deepEqual([f.policy('default'), f.policy('alpha')], [{ [other]: ['default'] }, {}]);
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
  const f = await fixture(t, { default: {}, alpha: {} });
  const path = join(f.root, 'proj');
  const { call, service } = await f.start();
  await addNew(call, path);
  for (const [profile, project] of [['default', 'alpha'], ['alpha', 'beta']]) {
    assert.equal((await call('PUT', '/api/workspaces/binding', { path, profile, projects: [project], expectHash: await hashOf(call, profile) })).status, 200);
  }
  // alpha's daemon holds work: pf refuses taking that Cell's last mapping (DAEMON-409), after default was unmapped.
  f.world.heldWork = ['alpha'];
  const first = await call('POST', '/api/workspaces/delete', { path, confirmName: 'proj', expect: (await call('GET', `/api/workspaces/delete?path=${q(path)}`)).body.expect });
  assert.equal(first.status, 409);
  assert.equal(first.body.code, 'DAEMON-409');
  assert.equal(first.body.source, 'pf');
  assert.match(first.body.error, /holds work[\s\S]*\n工作空间已停用并保留登记，处理后可重新删除。$/);
  assert.ok(existsSync(path));
  assert.equal((await f.registry()).workspaces[0].disabled, true);
  assert.equal(service.disabledAt(path), true);
  assert.deepEqual([f.mappings('default'), f.mappings('alpha')], [{}, { [path]: ['beta'] }]);
  f.world.heldWork = [];
  const plan = (await call('GET', `/api/workspaces/delete?path=${q(path)}`)).body;
  assert.deepEqual(plan.bindings, [{ profile: 'alpha', projects: ['beta'] }]);
  f.reset();
  assert.deepEqual((await call('POST', '/api/workspaces/delete', { path, confirmName: 'proj', expect: plan.expect })).body, { deleted: true, sessions: 0 });
  // Only alpha's section was left to write (its tables went on the first try).
  assert.deepEqual(f.writes(), ['alpha']);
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
  f.reset();
  const refused = await call('POST', '/api/workspaces/delete', { path, confirmName: 'proj', expect });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body.blockers, ['会话「新会话」正在运行，请先停止。']);
  assert.equal((await f.registry()).workspaces[0].disabled, undefined);
  assert.deepEqual(f.writes(), []);
  assert.deepEqual(f.mappings('default'), { [path]: ['alpha'] });
  assert.ok(existsSync(path));
});
