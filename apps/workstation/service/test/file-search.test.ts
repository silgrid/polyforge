// carries: apps/workstation/service/files.ts apps/workstation/service/station.ts
// GET /api/sessions/<id>/file-search?path=<relative path>: the regular files below the session's working directory whose
// path ends with the given path at a segment boundary (files.ts searchSessionFiles) — what a reply's file link falls back
// to when its path is not found where it says. Read-only, limited to the working directory, capped in matches and in
// entries scanned; never follows a symlink, skips .git and node_modules, and leaves out what it cannot read.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { searchSessionFiles } from '../files.ts';
import { createStation } from '../station.ts';

const password = 'fixture only';
const origin = 'https://station.test';
const linux = { timeout: 30_000, skip: process.platform !== 'linux' };
const root = process.getuid?.() === 0;
const idle: Adapter = { available: async () => true, start: async () => { throw new Error('No runtime in the search tests.'); } };

async function tree(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'pf-file-search-'));
  t.after(async () => {
    // A test may leave a folder unreadable: make it removable again first.
    await chmod(join(base, 'work', 'project', 'locked'), 0o755).catch(() => {});
    await rm(base, { recursive: true, force: true });
  });
  const workspace = join(base, 'work');
  const cwd = join(workspace, 'project');
  await mkdir(cwd, { recursive: true });
  const put = async (path: string, text = path) => {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), text);
  };
  return { base, workspace, cwd, put };
}

const query = (path: string) => `?${new URLSearchParams({ path })}`;

test('the search lists the files whose path ends with the given one, shallow ones first, by segment', linux, async t => {
  const { base, workspace, cwd, put } = await tree(t);
  await put('lib/kv_router/indexer/traits.rs');
  await put('indexer/traits.rs');
  await put('deep/a/b/c/indexer/traits.rs');
  await put('lib/xindexer/traits.rs');
  await put('lib/indexer/mytraits.rs');
  await put('docs/traits.rs/readme.md');
  await put('.repo/app/indexer/traits.rs');
  await put('.git/indexer/traits.rs');
  await put('web/node_modules/pkg/indexer/traits.rs');
  await writeFile(join(workspace, 'traits.rs'), 'beside the session');
  await mkdir(join(base, 'outside', 'indexer'), { recursive: true });
  await writeFile(join(base, 'outside', 'indexer', 'traits.rs'), 'outside the session');
  await symlink(join(base, 'outside'), join(cwd, 'outside-link'));
  await symlink(join(cwd, 'indexer', 'traits.rs'), join(cwd, 'lib', 'traits.rs'));

  const found = await searchSessionFiles(workspace, cwd, query('indexer/traits.rs'));
  assert.deepEqual(found, { path: 'indexer/traits.rs', truncated: false, matches: [
    'indexer/traits.rs', '.repo/app/indexer/traits.rs', 'lib/kv_router/indexer/traits.rs', 'deep/a/b/c/indexer/traits.rs',
  ] });
  // A bare name matches that name in any folder; a directory of that name is not a match.
  const named = await searchSessionFiles(workspace, cwd, query('traits.rs'));
  assert.deepEqual(named.matches, ['indexer/traits.rs', 'lib/xindexer/traits.rs', '.repo/app/indexer/traits.rs',
    'lib/kv_router/indexer/traits.rs', 'deep/a/b/c/indexer/traits.rs']);
  // The whole path from the working directory matches too; nothing found is an empty list.
  assert.deepEqual((await searchSessionFiles(workspace, cwd, query('lib/kv_router/indexer/traits.rs'))).matches,
    ['lib/kv_router/indexer/traits.rs']);
  assert.deepEqual(await searchSessionFiles(workspace, cwd, query('routing_host.rs')), { path: 'routing_host.rs', matches: [], truncated: false });
});

test('the search stops at its match and scan caps and says the list is cut short', linux, async t => {
  const { workspace, cwd, put } = await tree(t);
  for (let index = 0; index < 6; index += 1) await put(`m${index}/config.ts`);
  await put('z/late/config.ts');
  const capped = await searchSessionFiles(workspace, cwd, query('config.ts'), { matches: 4, scanned: 1_000 });
  assert.deepEqual(capped, { path: 'config.ts', truncated: true, matches: ['m0/config.ts', 'm1/config.ts', 'm2/config.ts', 'm3/config.ts'] });
  // 7 folders at the top, then 6 files in the first level below: the file in z/late lies past 12 entries scanned.
  const scanned = await searchSessionFiles(workspace, cwd, query('late/config.ts'), { matches: 20, scanned: 12 });
  assert.deepEqual(scanned, { path: 'late/config.ts', truncated: true, matches: [] });
  assert.deepEqual((await searchSessionFiles(workspace, cwd, query('late/config.ts'))).matches, ['z/late/config.ts']);
});

test('a path of several names is looked up below each folder named like its first, however deep the file lies', linux, async t => {
  const { workspace, cwd, put } = await tree(t);
  await put('.repo/polyforge/apps/client/src/renderer/FileView.tsx');
  for (let index = 0; index < 10; index += 1) await put(`capsules/c${index}/repos/x/apps/client/src/renderer/FileView.tsx`);
  // 2 + 1 + 10 entries listed, then .repo/polyforge's apps and its one lookup: the cap ends the walk before capsules/c0.
  const found = await searchSessionFiles(workspace, cwd, query('apps/client/src/renderer/FileView.tsx'), { matches: 20, scanned: 15 });
  assert.deepEqual(found, { path: 'apps/client/src/renderer/FileView.tsx', truncated: true,
    matches: ['.repo/polyforge/apps/client/src/renderer/FileView.tsx'] });
  // A folder of the first name without the rest below it is no match; a symlink on the way is not followed.
  await put('lib/apps/readme.md');
  await symlink(join(cwd, '.repo', 'polyforge', 'apps', 'client'), join(cwd, 'lib', 'apps', 'client'));
  const all = await searchSessionFiles(workspace, cwd, query('apps/client/src/renderer/FileView.tsx'));
  assert.equal(all.truncated, false);
  assert.deepEqual(all.matches, ['.repo/polyforge/apps/client/src/renderer/FileView.tsx',
    ...Array.from({ length: 10 }, (_, index) => `capsules/c${index}/repos/x/apps/client/src/renderer/FileView.tsx`)]);
});

test('the search leaves out a folder it cannot read and goes on', linux, async t => {
  const { workspace, cwd, put } = await tree(t);
  await put('locked/inner/notes.md');
  await put('open/notes.md');
  await chmod(join(cwd, 'locked'), 0o000);
  const found = await searchSessionFiles(workspace, cwd, query('notes.md'));
  // root reads any folder; another user's search skips the one it may not open without failing.
  assert.deepEqual(found.matches, root ? ['open/notes.md', 'locked/inner/notes.md'] : ['open/notes.md']);
  assert.equal(found.truncated, false);
});

async function station(t: TestContext) {
  const { base, workspace, cwd, put } = await tree(t);
  const state = join(base, 'state');
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(base, 'absent-pf') });
  await writeFile(join(state, 'workspaces.json'), JSON.stringify({ version: 1,
    workspaces: [{ path: cwd, name: 'project', addedAt: '2026-12-04T00:00:00.000Z' }] }), { mode: 0o600 });
  const server = createStation(config, { pi: idle, claude: idle });
  server.server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server.server, 'listening');
  const port = (server.server.address() as AddressInfo).port;
  const fetchAll = (path: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new Promise<{ status: number; cookie: string; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, agent: false, headers: { host: 'station.test', ...headers } },
        async (res: IncomingMessage) => {
          const chunks: Buffer[] = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve({ status: res.statusCode!, cookie: String(res.headers['set-cookie']).split(';', 1)[0], body: Buffer.concat(chunks).toString() });
        });
      req.on('error', reject);
      req.end(body);
    });
  const login = await fetchAll('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
  assert.equal(login.status, 200);
  const { cookie } = login;
  const created = await fetchAll('/api/agent/new', { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'ensure_session', harness: 'pi', cwd }) });
  assert.equal(created.status, 200, created.body);
  const id = JSON.parse(created.body).sessionId as string;
  const search = (path: string, headers: Record<string, string> = { cookie }, session = id) =>
    fetchAll(`/api/sessions/${session}/file-search${query(path)}`, { headers });
  return { base, workspace, cwd, put, id, cookie, fetchAll, search };
}

test('GET file-search answers the session\'s matches behind the host login, and refuses paths it does not take', linux, async t => {
  const { base, workspace, cwd, put, id, cookie, fetchAll, search } = await station(t);
  await put('src/indexer/traits.rs', 'fixture');
  const found = await search('indexer/traits.rs');
  assert.equal(found.status, 200, found.body);
  assert.deepEqual(JSON.parse(found.body), { path: 'indexer/traits.rs', matches: ['src/indexer/traits.rs'], truncated: false });

  for (const path of ['../project/src/indexer/traits.rs', '/etc/passwd', join(cwd, 'src/indexer/traits.rs'), '.', '..', 'a//b',
    'src/', 'a\\b', '\0', '', 'x'.repeat(256)]) {
    const reply = await search(path);
    assert.equal(reply.status, 400, JSON.stringify(path));
    assert.doesNotMatch(reply.body, new RegExp(base));
  }
  assert.equal((await fetchAll(`/api/sessions/${id}/file-search?path=a&path=b`, { headers: { cookie } })).status, 400);
  assert.equal((await search('traits.rs', { cookie }, 'missing')).status, 404);
  assert.equal((await search('traits.rs', {})).status, 401);
  assert.equal((await fetchAll(`/api/sessions/${id}/file-search${query('traits.rs')}`,
    { method: 'POST', headers: { cookie, origin, 'sec-fetch-site': 'same-origin' } })).status, 405);
  // The session's directory replaced by a symlink to elsewhere: no longer authorized.
  await mkdir(join(base, 'outside', 'src', 'indexer'), { recursive: true });
  await writeFile(join(base, 'outside', 'src', 'indexer', 'traits.rs'), 'outside the session');
  await rename(cwd, join(workspace, 'moved'));
  await symlink(join(base, 'outside'), cwd);
  const moved = await search('indexer/traits.rs');
  assert.equal(moved.status, 403);
  assert.doesNotMatch(moved.body, new RegExp(base));
});
