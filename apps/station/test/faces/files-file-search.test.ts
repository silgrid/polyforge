// carries: apps/station/src/faces/files.ts packages/files/src/files.ts apps/station/src/station.ts
// GET /api/sessions/<id>/file-search?path=<relative path>: the regular files below the session's working directory whose
// path ends with the given path at a segment boundary (files.ts searchSessionFiles) — what a reply's file link falls back
// to when its path is not found where it says. Read-only, limited to the working directory, capped in matches and in
// entries scanned; never follows a symlink, skips .git and node_modules, and leaves out what it cannot read.
// GET /api/sessions/<id>/workspace-search?path=: the same lookup in the host's other registered workspaces, or the
// workspace an absolute path lies in (searchWorkspaces, FILELINK2); the file routes then read that workspace's folder
// by its place id (workspacePlaceId).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { indexSessionFiles, searchSessionFiles, searchWorkspaces, workspacePlaceId } from '@polyforge/files';
import type { WorkspacePlace } from '@polyforge/files';
import { registeredFolders } from '../fixtures/workspaces.ts';
import { createStation } from '../../src/station.ts';

const password = 'fixture only';
const origin = 'https://station.test';
const fileTest = { timeout: 30_000 };
const root = process.getuid?.() === 0;
const idle: Adapter = { available: async () => true, start: async () => { throw new Error('No runtime in the search tests.'); } };

async function tree(t: TestContext) {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'pf-file-search-'));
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

test('the search lists the files whose path ends with the given one, shallow ones first, by segment', fileTest, async t => {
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

test('the search stops at its match and scan caps and says the list is cut short', fileTest, async t => {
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

test('a path of several names is looked up below each folder named like its first, however deep the file lies', fileTest, async t => {
  const { workspace, cwd, put } = await tree(t);
  await put('.repo/polyforge/apps/desktop/src/renderer/FileView.tsx');
  for (let index = 0; index < 10; index += 1) await put(`capsules/c${index}/repos/x/apps/desktop/src/renderer/FileView.tsx`);
  // 2 + 1 + 10 entries listed, then .repo/polyforge's apps and its one lookup: the cap ends the walk before capsules/c0.
  const found = await searchSessionFiles(workspace, cwd, query('apps/desktop/src/renderer/FileView.tsx'), { matches: 20, scanned: 15 });
  assert.deepEqual(found, { path: 'apps/desktop/src/renderer/FileView.tsx', truncated: true,
    matches: ['.repo/polyforge/apps/desktop/src/renderer/FileView.tsx'] });
  // A folder of the first name without the rest below it is no match; a symlink on the way is not followed.
  await put('lib/apps/readme.md');
  await symlink(join(cwd, '.repo', 'polyforge', 'apps', 'desktop'), join(cwd, 'lib', 'apps', 'desktop'));
  const all = await searchSessionFiles(workspace, cwd, query('apps/desktop/src/renderer/FileView.tsx'));
  assert.equal(all.truncated, false);
  assert.deepEqual(all.matches, ['.repo/polyforge/apps/desktop/src/renderer/FileView.tsx',
    ...Array.from({ length: 10 }, (_, index) => `capsules/c${index}/repos/x/apps/desktop/src/renderer/FileView.tsx`)]);
});

test('the search leaves out a folder it cannot read and goes on', fileTest, async t => {
  const { workspace, cwd, put } = await tree(t);
  await put('locked/inner/notes.md');
  await put('open/notes.md');
  await chmod(join(cwd, 'locked'), 0o000);
  const found = await searchSessionFiles(workspace, cwd, query('notes.md'));
  // root reads any folder; another user's search skips the one it may not open without failing.
  assert.deepEqual(found.matches, root ? ['open/notes.md', 'locked/inner/notes.md'] : ['open/notes.md']);
  assert.equal(found.truncated, false);
});

/** Two more registered workspaces beside the session's: osp-wx and gmi-ws, the owner's case (FILELINK2). */
async function workspaces(t: TestContext) {
  const found = await tree(t);
  const { workspace } = found;
  const osp = join(workspace, 'osp-wx');
  const gmi = join(workspace, 'gmi-ws');
  const put = async (folder: string, path: string, text = path) => {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), text);
  };
  await mkdir(osp, { recursive: true });
  await mkdir(gmi, { recursive: true });
  const place = (path: string, name: string): WorkspacePlace => ({ id: workspacePlaceId(path), name, path });
  const places = [place(found.cwd, 'project'), place(osp, 'osp-wx'), place(gmi, 'gmi-ws')];
  return { ...found, osp, gmi, places, putIn: put };
}

test('the workspace search finds a relative path in the other registered workspaces, .repo too, each match with its workspace', fileTest, async t => {
  const { workspace, cwd, osp, gmi, places, put, putIn } = await workspaces(t);
  await putIn(gmi, '.repo/ieops-datachain/kv-indexer/Cargo.toml');
  await putIn(osp, 'notes/Cargo.toml');
  // The session's directory was searched already (file-search): its files are not offered again.
  await put('ieops-datachain/kv-indexer/Cargo.toml');
  const gmiPlace = { workspace: workspacePlaceId(gmi), name: 'gmi-ws', root: gmi };
  assert.deepEqual(await searchWorkspaces(workspace, places, query('ieops-datachain/kv-indexer/Cargo.toml'), cwd), {
    path: 'ieops-datachain/kv-indexer/Cargo.toml', truncated: false,
    matches: [{ ...gmiPlace, path: '.repo/ieops-datachain/kv-indexer/Cargo.toml' }] });
  // Several: each with its workspace, in the order given (the station puts the session's own workspace first).
  assert.deepEqual((await searchWorkspaces(workspace, places, query('Cargo.toml'), cwd)).matches, [
    { workspace: workspacePlaceId(osp), name: 'osp-wx', root: osp, path: 'notes/Cargo.toml' },
    { ...gmiPlace, path: '.repo/ieops-datachain/kv-indexer/Cargo.toml' },
  ]);
  assert.deepEqual(await searchWorkspaces(workspace, places, query('routing_host.rs'), cwd), { path: 'routing_host.rs', matches: [], truncated: false });
  // Relative paths are names the file routes take: no climbing out, no absolute form of them.
  for (const path of ['../gmi-ws/x.rs', 'a//b', 'src/', '']) {
    await assert.rejects(searchWorkspaces(workspace, places, query(path), cwd), { httpStatus: 400 }, JSON.stringify(path));
  }
});

test('the workspace search never leaves the registered workspaces: no symlink followed, an unreadable workspace left out', fileTest, async t => {
  const { base, workspace, cwd, osp, gmi, places, putIn } = await workspaces(t);
  await mkdir(join(base, 'outside', 'secret'), { recursive: true });
  await writeFile(join(base, 'outside', 'secret', 'keys.toml'), 'outside');
  await symlink(join(base, 'outside'), join(osp, 'linked'));
  await symlink(join(base, 'outside', 'secret', 'keys.toml'), join(gmi, 'keys.toml'));
  assert.deepEqual((await searchWorkspaces(workspace, places, query('secret/keys.toml'), cwd)).matches, []);
  assert.deepEqual((await searchWorkspaces(workspace, places, query('keys.toml'), cwd)).matches, []);
  // A workspace outside the host root, or replaced by a symlink to elsewhere, is not read; the others still are.
  await putIn(gmi, 'lib/main.rs');
  const outside = { id: workspacePlaceId(join(base, 'outside')), name: 'outside', path: join(base, 'outside') };
  await rename(osp, join(workspace, 'osp-moved'));
  await symlink(join(base, 'outside'), osp);
  await writeFile(join(base, 'outside', 'main.rs'), 'outside');
  assert.deepEqual((await searchWorkspaces(workspace, [outside, ...places], query('main.rs'), cwd)).matches,
    [{ workspace: workspacePlaceId(gmi), name: 'gmi-ws', root: gmi, path: 'lib/main.rs' }]);
});

test('the workspace search shares its match cap and its time across the workspaces and says the list is cut short', fileTest, async t => {
  const { workspace, cwd, osp, gmi, places, putIn } = await workspaces(t);
  for (const folder of [osp, gmi]) for (let index = 0; index < 3; index += 1) await putIn(folder, `m${index}/config.ts`);
  const capped = await searchWorkspaces(workspace, places, query('config.ts'), cwd, { matches: 4, scanned: 1_000 });
  assert.equal(capped.truncated, true);
  assert.deepEqual(capped.matches.map(match => `${match.name}:${match.path}`),
    ['osp-wx:m0/config.ts', 'osp-wx:m1/config.ts', 'osp-wx:m2/config.ts', 'gmi-ws:m0/config.ts']);
  // Out of time before the first workspace: nothing listed, and said so.
  assert.deepEqual(await searchWorkspaces(workspace, places, query('config.ts'), cwd, undefined, -1),
    { path: 'config.ts', matches: [], truncated: true });
});

test('an absolute path names the innermost registered workspace holding it, its path below that folder', fileTest, async t => {
  const { base, workspace, cwd, gmi, places } = await workspaces(t);
  const inner = join(gmi, '.repo', 'nested');
  const all = [...places, { id: workspacePlaceId(inner), name: 'nested', path: inner }];
  const at = async (path: string) => (await searchWorkspaces(workspace, all, query(path), cwd)).matches;
  assert.deepEqual(await at(join(gmi, '.repo/ieops-datachain/kv-indexer/Cargo.toml')),
    [{ workspace: workspacePlaceId(gmi), name: 'gmi-ws', root: gmi, path: '.repo/ieops-datachain/kv-indexer/Cargo.toml' }]);
  assert.deepEqual(await at(`${gmi}/./a/../.repo/nested/x.rs`), [{ workspace: workspacePlaceId(inner), name: 'nested', root: inner, path: 'x.rs' }]);
  // The session's own directory is a registered workspace like any (the page opens it there before asking).
  assert.deepEqual(await at(join(cwd, 'src/a.rs')), [{ workspace: workspacePlaceId(cwd), name: 'project', root: cwd, path: 'src/a.rs' }]);
  assert.deepEqual(await at(gmi), [{ workspace: workspacePlaceId(gmi), name: 'gmi-ws', root: gmi, path: '' }]);
  // Outside every workspace, `..` included: nothing; the disk is not read for it.
  for (const path of [join(base, 'outside', 'x.rs'), `${gmi}-other/x.rs`, `${gmi}/../outside/x.rs`, '/etc/passwd', '/']) {
    assert.deepEqual(await at(path), [], path);
  }
});

async function station(t: TestContext, more: { path: string; name: string }[] = []) {
  const { base, workspace, cwd, put } = await tree(t);
  const state = join(base, 'state');
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(base, 'absent-pf') });
  for (const { path } of more) await mkdir(join(workspace, path), { recursive: true });
  config.pfCalls = await registeredFolders(state, [cwd, ...more.map(({ path, name }) => ({ path: join(workspace, path), name }))]);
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

test('GET file-search answers the session\'s matches behind the host login, and refuses paths it does not take', fileTest, async t => {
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
  // The session's directory replaced by a symlink to elsewhere: the request is refused.
  await mkdir(join(base, 'outside', 'src', 'indexer'), { recursive: true });
  await writeFile(join(base, 'outside', 'src', 'indexer', 'traits.rs'), 'outside the session');
  await rename(cwd, join(workspace, 'moved'));
  await symlink(join(base, 'outside'), cwd);
  const moved = await search('indexer/traits.rs');
  assert.equal(moved.status, 403);
  assert.doesNotMatch(moved.body, new RegExp(base));
});

test('GET workspace-search answers the other workspaces\' matches behind the host login; the file routes then read that folder', fileTest, async t => {
  const { workspace, put, id, cookie, fetchAll } = await station(t, [{ path: 'gmi-ws', name: 'gmi-ws' }]);
  const gmi = join(workspace, 'gmi-ws');
  await mkdir(join(gmi, '.repo', 'ieops-datachain', 'kv-indexer'), { recursive: true });
  await writeFile(join(gmi, '.repo', 'ieops-datachain', 'kv-indexer', 'Cargo.toml'), '[package]\nname = "kv-indexer"\n');
  await put('src/lib.rs');
  const search = (path: string, headers: Record<string, string> = { cookie }, session = id) =>
    fetchAll(`/api/sessions/${session}/workspace-search${query(path)}`, { headers });
  const place = workspacePlaceId(gmi);
  const found = await search('ieops-datachain/kv-indexer/Cargo.toml');
  assert.equal(found.status, 200, found.body);
  assert.deepEqual(JSON.parse(found.body), { path: 'ieops-datachain/kv-indexer/Cargo.toml', truncated: false,
    matches: [{ workspace: place, name: 'gmi-ws', root: gmi, path: '.repo/ieops-datachain/kv-indexer/Cargo.toml' }] });
  assert.deepEqual(JSON.parse((await search(join(gmi, 'README.md'))).body).matches, [{ workspace: place, name: 'gmi-ws', root: gmi, path: 'README.md' }]);
  assert.deepEqual(JSON.parse((await search('/etc/passwd')).body).matches, []);
  assert.equal((await search('Cargo.toml', {})).status, 401);
  assert.equal((await search('Cargo.toml', { cookie }, 'missing')).status, 404);
  // A workspace's place id reads files, not a session's searches.
  assert.equal((await search('Cargo.toml', { cookie }, place)).status, 404);

  // The files panel reads, downloads and saves below the workspace's folder by its place id.
  const file = '.repo/ieops-datachain/kv-indexer/Cargo.toml';
  const listing = await fetchAll(`/api/sessions/${place}/files${query('.repo/ieops-datachain')}`, { headers: { cookie } });
  assert.equal(listing.status, 200, listing.body);
  assert.deepEqual(JSON.parse(listing.body).entries.map((entry: { path: string }) => entry.path), ['.repo/ieops-datachain/kv-indexer']);
  const preview = await fetchAll(`/api/sessions/${place}/file-preview${query(file)}`, { headers: { cookie } });
  assert.equal(preview.status, 200, preview.body);
  const { text, version, writable } = JSON.parse(preview.body);
  assert.equal(text, '[package]\nname = "kv-indexer"\n');
  assert.equal(writable, true);
  const download = await fetchAll(`/api/sessions/${place}/file-download${query(file)}`, { headers: { cookie } });
  assert.equal(download.status, 200);
  assert.equal(download.body, text);
  const saved = await fetchAll(`/api/sessions/${place}/file-text${query(file)}`, { method: 'PUT', body: '[package]\n',
    headers: { cookie, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'text/plain; charset=utf-8', 'if-match': `"${version}"` } });
  assert.equal(saved.status, 200, saved.body);
  // Still no way out: a path that climbs, an id no registered workspace has, a session route the id does not open.
  assert.equal((await fetchAll(`/api/sessions/${place}/files${query('../project')}`, { headers: { cookie } })).status, 400);
  assert.equal((await fetchAll(`/api/sessions/${workspacePlaceId(join(workspace, 'other'))}/files`, { headers: { cookie } })).status, 404);
  assert.equal((await fetchAll(`/api/sessions/${place}/uploads?name=a.txt`, { method: 'POST', body: 'x',
    headers: { cookie, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/octet-stream' } })).status, 404);
});

// GET /api/sessions/<id>/file-index: the files the composer's 「@」 menu filters (files.ts indexSessionFiles), read inside the same boundary as the search.
test('the index lists the files below the working directory, shallow ones first, inside the search\'s boundary', fileTest, async t => {
  const { base, workspace, cwd, put } = await tree(t);
  await put('src/lib/file fuzzy.ts');
  await put('README.md');
  await put('src/app.ts');
  await put('.repo/app/main.go');
  await put('.git/config');
  await put('web/node_modules/pkg/index.js');
  await mkdir(join(cwd, 'empty'));
  await mkdir(join(base, 'outside'), { recursive: true });
  await writeFile(join(base, 'outside', 'secret.txt'), 'outside the session');
  await symlink(join(base, 'outside'), join(cwd, 'outside-link'));
  await symlink(join(cwd, 'README.md'), join(cwd, 'src', 'readme-link.md'));
  await mkdir(join(cwd, 'locked'));
  await put('locked/hidden.txt');
  if (!root) await chmod(join(cwd, 'locked'), 0o000);
  assert.deepEqual(await indexSessionFiles(workspace, cwd, ''), { truncated: false, files: [
    'README.md', ...(root ? ['locked/hidden.txt'] : []), 'src/app.ts', '.repo/app/main.go', 'src/lib/file fuzzy.ts',
  ] });
  // Each cap cuts the list short and says so.
  assert.deepEqual(await indexSessionFiles(workspace, cwd, '', { files: 2, scanned: 1000 }),
    { files: ['README.md', root ? 'locked/hidden.txt' : 'src/app.ts'], truncated: true });
  assert.equal((await indexSessionFiles(workspace, cwd, '', { files: 100, scanned: 3 })).truncated, true);
  await assert.rejects(indexSessionFiles(workspace, cwd, '?path=src'), { httpStatus: 400 });
});

// SLASHFIX: in a git repository the index lists what git does (tracked, and untracked but not ignored), each file still
// read through the same held folders; a repository nested untracked inside is listed whole, as git names it.
test('in a git repository the index leaves out what .gitignore ignores', fileTest, async t => {
  const { base, workspace, cwd, put } = await tree(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q');
  await put('.gitignore', 'target/\n*.log\n');
  await put('README.md');
  await put('src/app.ts');
  await put('src/debug.log');
  await put('target/release/app');
  await put('notes/plan.md');
  await put('vendor/lib/index.js');
  git('add', 'README.md', 'src/app.ts');
  git('-C', join(cwd, 'vendor', 'lib'), 'init', '-q');
  await symlink(join(base, 'outside'), join(cwd, 'notes', 'link'));
  assert.deepEqual(await indexSessionFiles(workspace, cwd, ''), { truncated: false, files: [
    '.gitignore', 'README.md', 'notes/plan.md', 'src/app.ts', 'vendor/lib/index.js',
  ] });
  // A folder below the repository's top reads its own part of it.
  assert.deepEqual(await indexSessionFiles(workspace, join(cwd, 'src'), ''), { truncated: false, files: ['app.ts'] });
});

test('at a workspace\'s root the index leaves out capsules and scratch, below it nothing more', fileTest, async t => {
  const { base, workspace, cwd, put, id, cookie, fetchAll } = await station(t);
  for (const path of ['AGENTS.md', 'www/scratch/z.md', '.repo/app/main.go', 'capsules/a/x.ts', 'scratch/tasks/y.log']) await put(path);
  const files = ['AGENTS.md', '.repo/app/main.go', 'www/scratch/z.md'];
  // The two folders take no place in the list either.
  assert.deepEqual(await indexSessionFiles(cwd, cwd, '', { files: 3, scanned: 1000 }), { files, truncated: false });
  // The host asks for its session at the workspace's root this way.
  assert.deepEqual(JSON.parse((await fetchAll(`/api/sessions/${id}/file-index`, { headers: { cookie } })).body), { files, truncated: false });
  // A session further down lists its own folders of these names; the search still finds what the index leaves out.
  assert.deepEqual((await indexSessionFiles(workspace, cwd, '')).files,
    ['AGENTS.md', '.repo/app/main.go', 'capsules/a/x.ts', 'scratch/tasks/y.log', 'www/scratch/z.md']);
  assert.deepEqual((await searchSessionFiles(cwd, cwd, query('y.log'))).matches, ['scratch/tasks/y.log']);
  // Nor does a repository there that ignores neither list them.
  execFileSync('git', ['init', '-q'], { cwd, env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1' } });
  assert.deepEqual(await indexSessionFiles(cwd, cwd, ''), { files, truncated: false });
});

test('GET file-index answers the session\'s files behind the host login', fileTest, async t => {
  const { base, workspace, cwd, put, id, cookie, fetchAll } = await station(t);
  await put('src/indexer/traits.rs', 'fixture');
  await put('notes.md', 'fixture');
  const index = (headers: Record<string, string> = { cookie }, session = id, more = '') =>
    fetchAll(`/api/sessions/${session}/file-index${more}`, { headers });
  const listed = await index();
  assert.equal(listed.status, 200, listed.body);
  assert.deepEqual(JSON.parse(listed.body), { files: ['notes.md', 'src/indexer/traits.rs'], truncated: false });
  assert.equal((await index({ cookie }, id, '?path=src')).status, 400);
  assert.equal((await index({ cookie }, 'missing')).status, 404);
  assert.equal((await index({})).status, 401);
  assert.equal((await fetchAll(`/api/sessions/${id}/file-index`, { method: 'POST', headers: { cookie, origin, 'sec-fetch-site': 'same-origin' } })).status, 405);
  await rename(cwd, join(workspace, 'moved'));
  await mkdir(join(base, 'outside'), { recursive: true });
  await symlink(join(base, 'outside'), cwd);
  const moved = await index();
  assert.equal(moved.status, 403);
  assert.doesNotMatch(moved.body, new RegExp(base));
});
