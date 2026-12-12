// carries: packages/workspace/src/workspaces.ts apps/workstation/service/cells.ts apps/workstation/service/station-pf.ts packages/workspace/src/workspace-index.ts packages/contract/src/workspaces.ts apps/workstation/service/test/station-fake.ts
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
import { HostSet, withEnv } from '../../settings/src/index.ts';
import { HttpError, json } from '../../../apps/workstation/service/http.ts';
import type { WorkspaceActivity } from '../src/workspace-index.ts';
import { createWorkspaces } from '../src/workspaces.ts';
import { fakeStation, ok, refuse } from '../../../apps/workstation/service/test/station-fake.ts';

type Reply = { status: number; body: Record<string, any> };
/** A Cell of the fixture: as its file says, or degraded (the registry says so), or invalid (its file does not parse). */
type CellSpec = { state?: 'degraded' | 'invalid'; executionDisabled?: string };
/** [memory_policy."<path>".<entry>] tables: path → entry → the lists it declares. */
type Policy = Record<string, Record<string, readonly ('record' | 'skip')[]>>;
/**
 * The station's answers a test steers: the AIHub's projects (`projects`), its project list refused (`projectsList`),
 * and a hook run on each project read (`onProjectRead`: a mapping written after the service read the Cell).
 */
type World = { projects: string[]; projectsList?: 'forbidden'; onProjectRead?: () => void };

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
  station.route('POST', '/config/check', ok({}), 'cell');
  const clock = { now: Date.parse('2026-11-30T10:00:00Z') };
  const servers: ReturnType<typeof createServer>[] = [];
  t.after(() => { for (const server of servers) server.close(); });

  async function start(activity?: WorkspaceActivity, installRoot?: string) {
    const service = createWorkspaces({ pf: station.pf, root, state, activity, installRoot, now: () => clock.now });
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
/** Registers a folder, made first when it is missing. */
const enroll = async (call: Call_, path: string) => {
  await mkdir(path, { recursive: true });
  return call('POST', '/api/workspaces/register', { path });
};
const register = (state: string, paths: string[]) => writeFile(join(state, 'workspaces.json'), JSON.stringify({ version: 1,
  workspaces: paths.map(path => ({ path, name: basename(path), addedAt: '2026-11-30T00:00:00.000Z' })) }), { mode: 0o600 });
/** The Cell's config hash as the index reads it. */
const hashOf = async (call: Call_, profile = 'default') =>
  (await call('GET', '/api/workspaces')).body.cells.find((cell: { profile: string }) => cell.profile === profile).configHash as string;
const sorted = (lines: string[]) => [...lines].sort();

const registerPath = (call: Call_, path: string) => call('POST', '/api/workspaces/register', { path });
const deregisterPath = (call: Call_, path: string) => call('POST', '/api/workspaces/deregister', { path });

test('register and deregister persist canonical paths and leave the workspace and Cell file intact', async t => {
  const f = await fixture(t);
  const { call } = await f.start({ busy: () => [], sessions: () => 2 }, join(f.base, 'install'));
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
  // Making a folder and deleting one are not the station's: no route adds, lists or deletes folders.
  assert.equal((await call('POST', '/api/workspaces', { name: 'old-route', create: true, bindings: [] })).status, 405);
  assert.equal((await call('POST', '/api/workspaces/delete', { path })).status, 404);
  assert.equal((await call('GET', '/api/workspaces/folders')).status, 404);
  assert.equal(existsSync(join(f.root, 'old-route')), false);
  assert.deepEqual(await deregisterPath(call, path), { status: 200, body: { deregistered: true, sessions: 2 } });
  const restarted = await f.start(undefined, join(f.base, 'install'));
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

test('deregistration is held only by running sessions or terminals; refusals leave protected directories intact', async t => {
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
  const { call } = await f.start({ busy: p => busy && p === path ? ['fixture terminal open'] : [], sessions: () => 0 }, install);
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
  assert.deepEqual(await f.registry(), saved);
  // A live capsule in the folder does not hold it: deregistering touches none.
  busy = false;
  await mkdir(join(path, 'capsules/live/repos'), { recursive: true });
  assert.deepEqual(await deregisterPath(call, path), { status: 200, body: { deregistered: true, sessions: 0 } });
  assert.equal(f.text('default'), cell);
  assert.equal(await readFile(join(protectedDir, 'marker'), 'utf8'), 'protected');
  assert.equal(await readFile(join(path, 'marker'), 'utf8'), 'in use');
  assert.ok((await stat(join(path, 'capsules/live/repos'))).isDirectory());
  assert.deepEqual(f.writes(), []);
});

test('registration fails closed on unreadable mappings, with an install root or without one (a source run)', async t => {
  const f = await fixture(t, { default: {}, broken: { state: 'invalid' } });
  const path = join(f.outside, 'project');
  await mkdir(path);
  for (const { call } of [await f.start(undefined, join(f.base, 'install')), await f.start()]) {
    assert.equal((await registerPath(call, path)).status, 503);
    assert.equal(existsSync(join(f.state, 'workspaces.json')), false);
  }
});

test('Cells whose execution pf keeps closed still read: the index lists every Cell and their mappings', async t => {
  const noSource = 'execution closed for a reason this index does not judge';
  const f = await fixture(t, { default: {}, polyforge: { executionDisabled: noSource }, 'gmi-aihub': { executionDisabled: noSource } });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  assert.equal((await enroll(call, path)).status, 200);
  const index = await call('GET', '/api/workspaces');
  assert.equal(index.status, 200, JSON.stringify(index.body));
  assert.equal(index.body.unavailable, undefined);
  assert.deepEqual(index.body.cells.map((cell: { profile: string; state: string; unreadable?: true }) => [cell.profile, cell.state, cell.unreadable ?? false]),
    [['default', 'serving', false], ['gmi-aihub', 'serving', false], ['polyforge', 'serving', false]]);
  assert.deepEqual(index.body.workspaces.map((row: { path: string }) => row.path), [path]);
});

test('registering a folder pf already maps reads its bindings from the Cells and writes no Cell file', async t => {
  const f = await fixture(t, { default: {}, alpha: {}, beta: { state: 'degraded' } });
  const path = join(f.root, 'shared');
  await mkdir(path);
  f.map('alpha', { [path]: ['x'] });
  f.map('beta', { [path]: ['y', 'z'] });
  const { call } = await f.start();
  const before = await call('GET', '/api/workspaces');
  assert.deepEqual(before.body.unregistered, [{ path, profile: 'alpha', projects: ['x'] }, { path, profile: 'beta', projects: ['y', 'z'] }]);
  assert.deepEqual(before.body.cells.map((cell: { profile: string; state: string }) => [cell.profile, cell.state]),
    [['default', 'serving'], ['alpha', 'serving'], ['beta', 'degraded']]);
  f.reset();
  const reply = await registerPath(call, path);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body.workspace.bindings, [{ profile: 'alpha', projects: ['x'] }, { profile: 'beta', projects: ['y', 'z'] }]);
  // A fresh registry read and nothing else: registering runs no init and writes no Cell file.
  assert.deepEqual(f.seen(), ['|GET /profiles']);
  assert.deepEqual([f.policy('alpha'), f.policy('beta')], [{}, {}]);
  assert.deepEqual((await call('GET', '/api/workspaces')).body.unregistered, []);
});

test('a folder the workstation cannot write is refused', { skip: process.getuid?.() === 0 && 'root writes any folder' }, async t => {
  const f = await fixture(t);
  const locked = join(f.root, 'locked');
  await mkdir(locked, { mode: 0o500 });
  // The mode is restored in the test body: after-hooks run in the order they were added, and the fixture's removal of
  // the whole tree was added first (a chmod after it found nothing, ENOENT, as a non-root run showed).
  try {
    const { call } = await f.start();
    const reply = await registerPath(call, locked);
    assert.deepEqual(reply, { status: 403, body: { error: '主机对该文件夹没有写权限。' } });
  } finally { await chmod(locked, 0o700); }
});

test('a registry write that fails registers nothing and leaves the folder', async t => {
  const f = await fixture(t);
  const { call, service } = await f.start();
  // The registry file turns into a non-empty directory after the service read it: the atomic rename fails.
  await mkdir(join(f.state, 'workspaces.json', 'blocker'), { recursive: true });
  const path = join(f.root, 'proj');
  assert.deepEqual(await enroll(call, path), { status: 503, body: { error: '无法保存工作空间登记表。' } });
  assert.deepEqual(service.registered(), []);
  assert.ok(existsSync(path));
});

test('a failed init keeps the registration and returns pf\'s own text', async t => {
  const f = await fixture(t);
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  // A directory stands where pf init writes the notes file: init refuses.
  await mkdir(join(path, 'AGENTS.md'), { recursive: true });
  assert.equal((await enroll(call, path)).status, 200);
  const failed = await call('POST', '/api/workspaces/init', { path, profile: null });
  assert.deepEqual(failed.body, { init: { ok: false, profile: null, error: `init: read ${join(path, 'AGENTS.md')}: is a directory` } });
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
  const path = join(f.root, 'proj');
  await mkdir(path);
  // gamma's file does not parse, which holds a registration through the route: the folder is registered on file.
  await register(f.state, [path]);
  const { call } = await f.start();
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
  await enroll(call, path);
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
  // A disabled folder cannot be registered again: it still is.
  assert.deepEqual(await registerPath(call, path), { status: 409, body: { error: '目录已登记或与已登记的工作空间互相嵌套。' } });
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
  // Deregistering is a route of its own (POST /api/workspaces/deregister), never a DELETE.
  assert.equal((await call('DELETE', `/api/workspaces?path=${q(path)}`)).status, 405);
});

test('rename and reorder persist across a restart; a damaged registry reads 503 and the next registration moves it aside', async t => {
  const f = await fixture(t);
  const first = await f.start();
  const a = join(f.root, 'a');
  const b = join(f.root, 'b');
  for (const path of [a, b]) assert.equal((await enroll(first.call, path)).status, 200);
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
  assert.equal((await enroll(damaged.call, c)).status, 200);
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
  assert.equal((await enroll(call, path)).status, 200);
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
  await enroll(call, path);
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

test('a Cell whose config cannot be read is marked unreadable: its mappings are unknown, so registering and binding refuse', async t => {
  const f = await fixture(t, { default: {}, beta: { state: 'degraded' } });
  const { call } = await f.start();
  const path = join(f.root, 'proj');
  await enroll(call, path);
  f.breakCell('beta');
  f.clock.now += 10_000;
  const { body: index } = await call('GET', '/api/workspaces');
  assert.deepEqual(index.cells.map((cell: Record<string, unknown>) => [cell.profile, cell.configHash === null, cell.unreadable]),
    [['default', false, undefined], ['beta', true, true]]);
  const next = join(f.root, 'next');
  assert.deepEqual(await enroll(call, next), { status: 503, body: { error: '无法确认 AIHub 已映射的目录。' } });
  assert.equal((await f.registry()).workspaces.length, 1);
  const bind = await call('PUT', '/api/workspaces/binding', { path, profile: 'beta', projects: ['alpha'], expectHash: 'absent' });
  assert.equal(bind.status, 409);
  assert.equal(bind.body.error, '当前无法读取该 AIHub 的配置。');
  f.map('beta', {});
  assert.equal((await registerPath(call, next)).status, 200);
});

test('the index is shared for 10 s, re-read after own pf writes, and degrades when pf cannot be read', async t => {
  const f = await fixture(t);
  const { call, service } = await f.start();
  const path = join(f.root, 'proj');
  await enroll(call, path);
  f.reset();
  // The registration's fresh read is shared too.
  await call('GET', '/api/workspaces');
  await call('GET', '/api/workspaces');
  assert.equal(f.registryReads(), 0);
  f.clock.now += 10_000;
  const hash = (await call('GET', '/api/workspaces')).body.cells[0].configHash;
  assert.equal(f.registryReads(), 1);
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
  // Unknown mappings hold a registration.
  assert.deepEqual(await enroll(call, join(f.root, 'next')), { status: 503, body: { error: '无法确认 AIHub 已映射的目录。' } });
});


test('a project the Cell maps to another directory is refused up front, in the owner\'s words', async t => {
  const f = await fixture(t, { default: {}, alpha: {} });
  const a = join(f.root, 'a');
  await mkdir(a);
  f.map('default', { [a]: ['alpha', 'beta'] });
  await register(f.state, [a]);
  const { call } = await f.start();
  const b = join(f.root, 'b');
  assert.equal((await enroll(call, b)).status, 200);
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
  assert.equal((await enroll(call, b)).status, 200);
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

test('pf\'s own project-taken refusal (a mapping the service had not read) reads in the owner\'s words', async t => {
  const f = await fixture(t);
  const a = join(f.root, 'a');
  await mkdir(a);
  await register(f.state, [a]);
  // A maps alpha only once the service has read the Cell and checks the project: pf finds it when it writes.
  const mapLater = () => { f.world.onProjectRead = () => { f.world.onProjectRead = undefined; f.map('default', { [a]: ['alpha'] }); }; };
  const { call } = await f.start();
  const b = join(f.root, 'b');
  assert.equal((await enroll(call, b)).status, 200);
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
  assert.equal((await enroll(call, b)).status, 200);
  // Binding says why at once and writes nothing.
  const taken = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'public', projects: ['alpha'], expectHash: await hashOf(call, 'public') });
  assert.equal(taken.status, 409);
  assert.match(taken.body.error, /^项目 alpha 已绑定到工作空间 polyforge（AIHub public）。/);
  // Two steps: clear A (the Cell's only mapping: allowed now, the Cell is unbound), then bind B.
  const cleared = await call('PUT', '/api/workspaces/binding', { path: a, profile: 'public', projects: [], expectHash: await hashOf(call, 'public') });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual([f.mappings('public'), f.policy('public')], [{}, {}]);
  const bound = await call('PUT', '/api/workspaces/binding', { path: b, profile: 'public', projects: ['alpha'], expectHash: await hashOf(call, 'public') });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  assert.deepEqual(f.mappings('public'), { [b]: ['alpha'] });
  // And A, holding nothing, is deregistered: the Cell keeps B.
  assert.deepEqual((await deregisterPath(call, a)).body, { deregistered: true, sessions: 0 });
  assert.deepEqual(f.mappings('public'), { [b]: ['alpha'] });
});

