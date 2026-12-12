// carries: packages/hub/src/host-aihub.ts packages/hub/src/projects.ts apps/workstation/service/workspaces.ts apps/workstation/service/settings-service.ts apps/workstation/service/test/station-fake.ts packages/hub/test/projects-hub.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createHostAihub, defaultHubFacts, defaultHubIdentity, isBuiltinServer, readBuiltinRecord } from '../src/host-aihub.ts';
import type { DefaultHub } from '../src/host-aihub.ts';
import type { HttpError } from '../../../apps/workstation/service/http.ts';
import { createProjectsRoute } from '../src/projects.ts';
import { createSettingsService } from '../../../apps/workstation/service/settings-service.ts';
import { createWorkspaces } from '../../../apps/workstation/service/workspaces.ts';
import { serveRoute } from '../../../apps/workstation/service/test/data-routes.ts';
import { projectsHub } from './projects-hub.ts';
import { fakeStation, ok } from '../../../apps/workstation/service/test/station-fake.ts';

const linux = { skip: process.platform !== 'linux', timeout: 30_000 };
const admin = { userId: 'usr_owner', displayName: '张三', login: 'zhang' };
/** The default Cell's file (cli.toml): a key set or not, its server. */
type DefaultFile = { key: boolean; server: string };
const config = (key: boolean, server = 'http://localhost:8420'): DefaultFile => ({ key, server });
/** cli.toml as a DefaultFile says. */
const defaultToml = (file: DefaultFile) => `server = ${JSON.stringify(file.server)}\n${file.key ? 'api_key = "fixture-key"\n' : ''}`;
/** The users of a fake AIHub whose key is the admin's. */
const owner = [{ id: 'usr_owner', display_name: '张三', user_type: 'human', role: 'admin' }];
const projectRows = (names: string[]) => names.map(name => ({ id: `prj_${name}`, name, status: 'active', members: [] }));

/** A host's state directory and the in-process station whose default Cell file is `defaultConfig`, with aihub/state.json when given. */
async function stationHost(t: TestContext, defaultConfig: DefaultFile, record?: unknown) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-host-aihub-')));
  const state = join(root, 'state');
  const workspace = join(root, 'work');
  for (const dir of [join(state, 'aihub'), workspace]) await mkdir(dir, { recursive: true });
  const station = fakeStation({ root: join(root, 'station'), cells: {} });
  /** Rewrites the default Cell's file. */
  const writeDefault = (file: DefaultFile) => writeFile(join(station.configDir, 'cli.toml'), defaultToml(file), { mode: 0o600 });
  await writeDefault(defaultConfig);
  if (record) await writeFile(join(state, 'aihub', 'state.json'), JSON.stringify(record), { mode: 0o600 });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, state, workspace, station, writeDefault };
}

test('the default Cell\'s identity: builtin, placeholder, foreign, or unknown without evidence', () => {
  const record = { enabled: true, identity: admin };
  const local = { apiKey: true, server: 'http://localhost:8420/' };
  assert.equal(defaultHubIdentity(record, local), 'builtin');
  assert.equal(defaultHubIdentity(record, {}), 'builtin');
  // The owner pointed the root table elsewhere after the built-in AIHub was made: it is someone else's now.
  assert.equal(defaultHubIdentity(record, { apiKey: true, server: 'https://hub.example.test' }), 'foreign');
  assert.equal(defaultHubIdentity(undefined, { apiKey: false, server: 'http://localhost:8420' }), 'placeholder');
  assert.equal(defaultHubIdentity({ enabled: false }, { apiKey: false }), 'placeholder');
  // A key without the built-in AIHub's record (a hand-made Cell, a dist workstation's) or another server: foreign.
  assert.equal(defaultHubIdentity(undefined, local), 'foreign');
  assert.equal(defaultHubIdentity(undefined, { apiKey: false, server: 'https://hub.example.test/' }), 'foreign');
  assert.equal(defaultHubIdentity(undefined, { server: 'http://127.0.0.1:8420' }), 'foreign');
  // pf did not report the key: no evidence either way.
  assert.equal(defaultHubIdentity(undefined, { server: 'http://localhost:8420' }), undefined);
  assert.equal(defaultHubIdentity(undefined, {}), undefined);

  for (const server of ['http://localhost:8420', 'http://localhost:8420/', 'http://LOCALHOST:8420']) assert.ok(isBuiltinServer(server), server);
  for (const server of ['https://localhost:8420', 'http://localhost:8421', 'http://127.0.0.1:8420', 'http://localhost:8420/x', 'nope']) {
    assert.ok(!isBuiltinServer(server), server);
  }
  // pf's rows: api_key's `set` is omitted when no key is set; a document without the row reports nothing.
  const listed = (key: boolean) => ({ file: { exists: true, sha256: 'a'.repeat(64) }, items: [{ key: 'server', value: 'http://localhost:8420', source: 'file' },
    { key: 'api_key', ...(key ? { set: true } : {}), source: key ? 'file' : 'default' }] });
  assert.deepEqual(defaultHubFacts(listed(true)), { apiKey: true, server: 'http://localhost:8420' });
  assert.deepEqual(defaultHubFacts(listed(false)), { apiKey: false, server: 'http://localhost:8420' });
  assert.deepEqual(defaultHubFacts({ items: [] }, 'https://hub.example.test/'), { server: 'https://hub.example.test/' });
  assert.deepEqual(defaultHubFacts(undefined), {});
});

test('state.json is read only as the host wrote it: a regular file, the identity fields, never anything else', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-aihub-record-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'aihub'));
  const file = join(root, 'aihub', 'state.json');
  assert.equal(readBuiltinRecord(root), undefined);
  assert.equal(readBuiltinRecord(undefined), undefined);
  await writeFile(file, JSON.stringify({ enabled: true, identity: { ...admin, createdAt: '2026-12-01T00:00:00Z', key: 'must-not-travel' }, extra: 1 }));
  assert.deepEqual(readBuiltinRecord(root), { enabled: true, identity: { ...admin, createdAt: '2026-12-01T00:00:00Z' } });
  await writeFile(file, JSON.stringify({ enabled: false }));
  assert.deepEqual(readBuiltinRecord(root), { enabled: false });
  await writeFile(file, JSON.stringify({ enabled: true, identity: { userId: 'bad id', displayName: 'x' } }));
  assert.deepEqual(readBuiltinRecord(root), { enabled: true });
  await writeFile(file, '{not json');
  assert.equal(readBuiltinRecord(root), undefined);
  // A symlink is not followed.
  await rm(file);
  await writeFile(join(root, 'elsewhere.json'), JSON.stringify({ enabled: true, identity: admin }));
  await symlink(join(root, 'elsewhere.json'), file);
  assert.equal(readBuiltinRecord(root), undefined);
});

test('the default Cell the routes share: its identity from state.json and pf; its state is never known to the station', linux, async t => {
  const builtin = await stationHost(t, config(true), { enabled: true, identity: admin });
  assert.deepEqual(await createHostAihub({ state: builtin.state, pf: builtin.station.pf, cwd: builtin.workspace }).defaultHub(),
    { identity: 'builtin', state: 'unsupported' });
  const placeholder = await stationHost(t, config(false));
  assert.deepEqual(await createHostAihub({ state: placeholder.state, pf: placeholder.station.pf, cwd: placeholder.workspace }).defaultHub(),
    { identity: 'placeholder', state: 'unsupported' });
});

test('projects: the placeholder default is left out, the built-in AIHub comes first, and while it is down pf is not asked', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pf-aihub-projects-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const hub = projectsHub(base, {
    cells: [{ profile: 'public', state: 'serving', server: 'https://public.example.com:443' },
      { profile: 'default', state: 'degraded', server: 'http://localhost:8420' }],
    hubs: { public: { me: 'usr_owner', users: owner, projects: [] }, default: { me: 'usr_owner', users: owner, projects: [] } },
  });
  let defaultHub: DefaultHub = { identity: 'placeholder', state: 'unsupported' };
  const served = await serveRoute(t, createProjectsRoute({ pf: hub.pf, cwd: base, builtin: async () => defaultHub }));
  /** Whether the default Cell's AIHub was asked anything. */
  const askedDefault = () => hub.calls().some(call => call.profile === 'default');

  assert.deepEqual((await served.raw('/api/settings/projects')).body.cells.map((row: { profile: string }) => row.profile), ['public']);
  assert.ok(!askedDefault());

  defaultHub = { identity: 'builtin', state: 'stopped' };
  const stopped = (await served.raw('/api/settings/projects')).body.cells;
  assert.deepEqual(stopped[0], { profile: 'default', state: 'degraded', server: 'http://localhost:8420', builtin: true, canCreate: false,
    createBlock: '内置 AIHub 已停止，启动后可管理项目。', issue: { reason: 'stopped', error: '内置 AIHub 已停止，启动后可管理项目。' } });
  assert.equal(stopped[1].profile, 'public');
  assert.ok(!askedDefault());
  defaultHub = { identity: 'builtin', state: 'starting' };
  assert.equal((await served.raw('/api/settings/projects')).body.cells[0].issue.error, '内置 AIHub 正在启动，就绪后可管理项目。');
  defaultHub = { identity: 'builtin', state: 'failed' };
  assert.equal((await served.raw('/api/settings/projects')).body.cells[0].issue.error, '内置 AIHub 出现故障，可在「连接」页查看原因。');

  // Running: its projects as any Cell's, an admin may create (「还没有项目」 offers 「新建项目」).
  defaultHub = { identity: 'builtin', state: 'running' };
  const up = (await served.raw('/api/settings/projects')).body.cells[0];
  assert.equal(up.profile, 'default');
  assert.equal(up.builtin, true);
  assert.equal(up.canCreate, true);
  assert.deepEqual(up.projects, []);
  assert.equal(up.me.admin, true);
  // A foreign default Cell reads as before.
  defaultHub = { identity: 'foreign', state: 'unsupported' };
  const foreign = (await served.raw('/api/settings/projects')).body.cells.find((row: { profile: string }) => row.profile === 'default');
  assert.equal(foreign.builtin, undefined);
});

test('workspaces: the index marks the built-in AIHub and the placeholder; binding a stopped built-in AIHub is refused', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pf-aihub-workspaces-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'workspace');
  const state = join(base, 'state');
  for (const dir of [root, state, join(root, 'alpha')]) await mkdir(dir, { recursive: true });
  const hub = projectsHub(join(base, 'station'), { cells: [{ profile: 'default', state: 'degraded' }, { profile: 'public', state: 'serving' }],
    hubs: { default: { me: 'usr_owner', users: owner, projects: projectRows(['alpha', 'beta']) } } });
  let defaultHub: DefaultHub = { identity: 'builtin', state: 'stopped' };
  const service = createWorkspaces({ pf: hub.pf, root, state, builtin: async () => defaultHub });
  const served = await serveRoute(t, service.handle);
  const index = async () => { service.invalidate(); return (await served.raw('/api/workspaces')).body; };

  assert.deepEqual((await index()).cells.map((row: Record<string, unknown>) => [row.profile, row.builtin, row.placeholder]),
    [['default', 'stopped', undefined], ['public', undefined, undefined]]);
  // Its project list is not asked for while it is down.
  assert.deepEqual((await served.raw('/api/workspaces/projects?profile=default')).body, { candidates: null, reason: 'stopped' });
  // Binding a workspace to it is refused with the reason; nothing is written.
  assert.equal((await served.raw('/api/workspaces/register', { method: 'POST', body: { path: join(root, 'alpha') } })).status, 200);
  const { configHash } = (await index()).cells[0];
  const bind = await served.raw('/api/workspaces/binding', { method: 'PUT', body: { path: join(root, 'alpha'), profile: 'default',
    projects: ['alpha'], expectHash: configHash } });
  assert.deepEqual([bind.status, bind.body.error], [409, '内置 AIHub 未运行，启动后才能绑定它的项目。']);

  // Running: it binds like any Cell.
  defaultHub = { identity: 'builtin', state: 'running' };
  assert.equal((await index()).cells[0].builtin, 'running');
  const bound = await served.raw('/api/workspaces/binding', { method: 'PUT', body: { path: join(root, 'alpha'), profile: 'default',
    projects: ['alpha'], expectHash: configHash } });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  assert.deepEqual((await served.raw('/api/workspaces/projects?profile=default')).body.candidates.map((row: { name: string }) => row.name),
    ['alpha', 'beta']);

  defaultHub = { identity: 'placeholder', state: 'unsupported' };
  assert.equal((await index()).cells[0].placeholder, true);
  const placeholder = await served.raw('/api/workspaces/binding', { method: 'PUT', body: { path: join(root, 'alpha'), profile: 'default',
    projects: ['beta'], expectHash: (await index()).cells[0].configHash } });
  assert.deepEqual([placeholder.status, placeholder.body.error], [409, '此主机没有默认 AIHub（pf 的 default 未配置），不能绑定它的项目。']);
});

test('settings: the default Cell names its identity, and the built-in AIHub\'s key is not replaced from the page', linux, async t => {
  const host = await stationHost(t, config(false));
  host.station.route('GET', '/profiles', ok({ dir: '/fixture/config', profiles: [
    { profile: 'default', state: 'degraded', valid: true, server: 'http://localhost:8420', workspaces: [] },
    { profile: 'public', state: 'serving', valid: true, server: 'https://hub.example.test:443', workspaces: [] },
  ] }), 'host');
  const service = createSettingsService({ pf: host.station.pf, cwd: host.workspace, state: host.state, selectPi: () => undefined });
  const verify = () => {};
  const identities = async () => (await service.read(verify)).cells?.map(defaultHub => [defaultHub.id, (defaultHub as { identity?: string }).identity]);
  // No record, no key, localhost:8420: pf's placeholder. Another Cell has no mark.
  assert.deepEqual(await identities(), [['default', 'placeholder'], ['public', undefined]]);
  await writeFile(join(host.state, 'aihub', 'state.json'), JSON.stringify({ enabled: true, identity: admin }));
  await host.writeDefault(config(true));
  assert.deepEqual(await identities(), [['default', 'builtin'], ['public', undefined]]);
  await assert.rejects(service.write({ kind: 'cell-rotate-key', id: 'default', apiKey: 'fixture-rotated-key' }, verify),
    (error: HttpError) => error.status === 400 && error.message === '内置 AIHub 的密钥由主机管理，不能更换。');
  assert.ok(!host.station.seen.some(line => line.includes('verify-key')));
  // The owner pointed the default Cell elsewhere: foreign, shown and rotated as before.
  await host.writeDefault(config(true, 'https://hub.example.test'));
  assert.deepEqual(await identities(), [['default', undefined], ['public', undefined]]);
  const rotated = await service.write({ kind: 'cell-rotate-key', id: 'default', apiKey: 'fixture-rotated-key' }, verify);
  assert.equal(rotated.kind, 'cell-rotate-key');
});
