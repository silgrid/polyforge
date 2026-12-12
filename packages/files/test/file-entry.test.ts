// carries: packages/files/src/files.ts apps/workstation/service/station.ts packages/files/src/workspace-shell.ts apps/workstation/service/event-stream.ts
// The file tree's row menu on the host: /api/sessions/<id>/file-entry creates a file or a folder (POST), renames one in
// its folder (PATCH) and deletes one, a folder with everything in it (DELETE), under the session's working directory
// only (files.ts sessionFileEntry): never through a symlink, never over a name already taken, never outside. Only the
// host login reaches it; a step agent has none. A terminal opens in a folder below the session's directory the same way.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Adapter } from '../../../apps/workstation/service/adapters/types.ts';
import { readConfig } from '../../../apps/workstation/service/config.ts';
import { createStation } from '../../../apps/workstation/service/station.ts';

const password = 'fixture only';
const origin = 'https://station.test';
const linux = { timeout: 30_000, skip: process.platform !== 'linux' };

const idle: Adapter = { available: async () => true, start: async () => { throw new Error('No runtime in the file entry tests.'); } };

type Reply = { status: number; headers: IncomingHttpHeaders; body: Buffer; json: () => Record<string, unknown> };

async function setup(t: TestContext, { deleted = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-file-entry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'work');
  const state = join(dir, 'state');
  const cwd = join(workspace, 'project');
  const outside = join(dir, 'outside');
  await mkdir(cwd, { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, 'keep.txt'), 'outside the workspace');
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(dir, 'absent-pf') });
  const registry = (gone: boolean) => writeFile(join(state, 'workspaces.json'), JSON.stringify({ version: 1,
    workspaces: gone ? [] : [{ path: cwd, name: 'project', addedAt: '2026-12-04T00:00:00.000Z' }],
    ...gone && { deleted: [{ path: cwd, name: 'project', deletedAt: '2026-12-04T01:00:00.000Z' }] } }), { mode: 0o600 });
  await mkdir(state, { recursive: true });
  await registry(false);
  const start = async () => {
    const station = createStation(config, { pi: idle, claude: idle });
    station.server.listen(0, '127.0.0.1');
    await once(station.server, 'listening');
    return { station, port: (station.server.address() as AddressInfo).port };
  };
  let { station, port } = await start();
  t.after(() => station.close());
  const fetchAll = (path: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new Promise<Reply>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, agent: false, headers: { host: 'station.test', ...headers } }, async res => {
        const chunks: Buffer[] = [];
        for await (const chunk of res) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        resolve({ status: res.statusCode!, headers: res.headers, body: bytes, json: () => JSON.parse(bytes.toString()) });
      });
      req.on('error', reject);
      req.end(body);
    });
  const login = async () => {
    const reply = await fetchAll('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
    assert.equal(reply.status, 200);
    return String(reply.headers['set-cookie']).split(';', 1)[0];
  };
  let cookie = await login();
  const created = await fetchAll('/api/agent/new', { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'ensure_session', harness: 'pi', cwd }) });
  assert.equal(created.status, 200, created.body.toString());
  const id = JSON.parse(created.body.toString()).sessionId as string;
  if (deleted) {
    await station.close();
    await registry(true);
    ({ station, port } = await start());
    cookie = await login();
  }
  const route = `/api/sessions/${id}/file-entry`;
  const send = (method: string, body: object, headers: Record<string, string> = { cookie }) =>
    fetchAll(route, { method, headers: { origin, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const entry = {
    create: (parent: string, name: string, kind: 'file' | 'directory', headers?: Record<string, string>) => send('POST', { parent, name, kind }, headers),
    rename: (path: string, name: string, headers?: Record<string, string>) => send('PATCH', { path, name }, headers),
    remove: (path: string, headers: Record<string, string> = { cookie }) =>
      fetchAll(`${route}?path=${encodeURIComponent(path)}`, { method: 'DELETE', headers: { origin, ...headers } }),
  };
  return { dir, workspace, cwd, outside, id, cookie, fetchAll, entry };
}

test('a file and a folder are created under the session directory; a name already taken is refused and kept', linux, async t => {
  const { cwd, entry } = await setup(t);
  const file = await entry.create('', 'notes.md', 'file');
  assert.equal(file.status, 201, file.body.toString());
  assert.deepEqual(file.json(), { path: 'notes.md', kind: 'file' });
  assert.equal(await readFile(join(cwd, 'notes.md'), 'utf8'), '');
  const folder = await entry.create('', 'src', 'directory');
  assert.equal(folder.status, 201);
  assert.deepEqual(folder.json(), { path: 'src', kind: 'directory' });
  assert.ok((await stat(join(cwd, 'src'))).isDirectory());
  assert.equal((await entry.create('src', 'main.ts', 'file')).status, 201);
  assert.ok((await stat(join(cwd, 'src', 'main.ts'))).isFile());

  await writeFile(join(cwd, 'notes.md'), 'kept');
  for (const kind of ['file', 'directory'] as const) {
    const taken = await entry.create('', 'notes.md', kind);
    assert.equal(taken.status, 409);
    assert.match(String(taken.json().error), /已有同名/);
  }
  assert.equal(await readFile(join(cwd, 'notes.md'), 'utf8'), 'kept');
  assert.equal((await entry.create('', 'a', 'link' as 'file')).status, 400);
  assert.equal((await entry.create('missing', 'a.txt', 'file')).status, 404);
});

test('a rename stays in its folder and never takes a name already there', linux, async t => {
  const { cwd, entry } = await setup(t);
  await mkdir(join(cwd, 'docs'));
  await writeFile(join(cwd, 'docs', 'a.md'), 'A');
  await writeFile(join(cwd, 'docs', 'b.md'), 'B');
  await mkdir(join(cwd, 'docs', 'empty'));
  await mkdir(join(cwd, 'old'));
  await writeFile(join(cwd, 'old', 'inner.txt'), 'inside');

  const renamed = await entry.rename('docs/a.md', 'c.md');
  assert.equal(renamed.status, 200, renamed.body.toString());
  assert.deepEqual(renamed.json(), { path: 'docs/c.md', kind: 'file' });
  assert.equal(await readFile(join(cwd, 'docs', 'c.md'), 'utf8'), 'A');
  await assert.rejects(lstat(join(cwd, 'docs', 'a.md')));
  const folder = await entry.rename('old', 'new');
  assert.equal(folder.status, 200);
  assert.deepEqual(folder.json(), { path: 'new', kind: 'directory' });
  assert.equal(await readFile(join(cwd, 'new', 'inner.txt'), 'utf8'), 'inside');

  // A file onto a file, a folder onto an empty folder: both refused, both kept.
  const onFile = await entry.rename('docs/c.md', 'b.md');
  assert.equal(onFile.status, 409);
  assert.match(String(onFile.json().error), /已有同名/);
  assert.equal(await readFile(join(cwd, 'docs', 'b.md'), 'utf8'), 'B');
  assert.equal(await readFile(join(cwd, 'docs', 'c.md'), 'utf8'), 'A');
  assert.equal((await entry.rename('new', 'docs')).status, 409);
  await writeFile(join(cwd, 'docs', 'empty-peer.txt'), '');
  assert.equal((await entry.rename('docs/empty-peer.txt', 'empty')).status, 409);
  assert.deepEqual((await readdir(join(cwd, 'docs'))).sort(), ['b.md', 'c.md', 'empty', 'empty-peer.txt']);
  assert.deepEqual(await readdir(join(cwd, 'docs', 'empty')), []);
  // A name is one name: no moving into another folder by a slash, no `..`.
  for (const name of ['../c.md', 'x/y', '..', '']) assert.equal((await entry.rename('docs/c.md', name)).status, 400, name);
  assert.equal((await entry.rename('docs/missing.md', 'z.md')).status, 404);
});

test('a rename never overwrites an entry that took the new name meanwhile', linux, async t => {
  const { cwd, entry } = await setup(t);
  await writeFile(join(cwd, 'mine.txt'), 'mine');
  await mkdir(join(cwd, 'folder'));
  // The seam of the window between the service's checks and its take of the name: whatever the rename path calls
  // on the new name, someone else's entry is put there first, then the real call runs.
  const planted = async (to: unknown) => {
    if (String(to).endsWith('/theirs.txt')) await writeFile(join(cwd, 'theirs.txt'), 'someone else');
  };
  const renamed = fs.promises.rename;
  const linked = fs.promises.link;
  const seam = [
    t.mock.method(fs.promises, 'rename', async (from: fs.PathLike, to: fs.PathLike) => { await planted(to); return renamed(from, to); }),
    t.mock.method(fs.promises, 'link', async (from: fs.PathLike, to: fs.PathLike) => { await planted(to); return linked(from, to); }),
  ];
  syncBuiltinESMExports();
  try {
    const taken = await entry.rename('mine.txt', 'theirs.txt');
    assert.equal(taken.status, 409, taken.body.toString());
    assert.match(String(taken.json().error), /已有同名/);
    assert.equal(await readFile(join(cwd, 'theirs.txt'), 'utf8'), 'someone else');
    assert.equal(await readFile(join(cwd, 'mine.txt'), 'utf8'), 'mine');
    const folder = await entry.rename('folder', 'theirs.txt');
    assert.equal(folder.status, 409);
    assert.ok((await stat(join(cwd, 'folder'))).isDirectory());
    assert.equal(await readFile(join(cwd, 'theirs.txt'), 'utf8'), 'someone else');
  } finally {
    for (const mock of seam) mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a delete removes a file, or a folder and all inside it, never what a symlink in it points to', linux, async t => {
  const { cwd, outside, entry } = await setup(t);
  await writeFile(join(cwd, 'gone.txt'), 'bye');
  await mkdir(join(cwd, 'tree', 'deep', 'deeper'), { recursive: true });
  await writeFile(join(cwd, 'tree', 'deep', 'deeper', 'leaf.txt'), 'leaf');
  await symlink(outside, join(cwd, 'tree', 'deep', 'to-outside'));
  await symlink(join(outside, 'keep.txt'), join(cwd, 'tree', 'file-link'));

  assert.equal((await entry.remove('gone.txt')).status, 200);
  await assert.rejects(lstat(join(cwd, 'gone.txt')));
  const tree = await entry.remove('tree');
  assert.equal(tree.status, 200, tree.body.toString());
  assert.deepEqual(tree.json(), { path: 'tree', kind: 'directory' });
  await assert.rejects(lstat(join(cwd, 'tree')));
  assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'outside the workspace');
  assert.deepEqual(await readdir(outside), ['keep.txt']);
  // Never the session directory itself; a missing one is 404.
  assert.equal((await entry.remove('')).status, 400);
  assert.equal((await entry.remove('missing')).status, 404);
  assert.ok((await stat(cwd)).isDirectory());
});

test('no path leaves the session directory: `..`, absolute paths and symlinks — a leaf or on the way — are refused', linux, async t => {
  const { cwd, outside, workspace, entry } = await setup(t);
  await symlink(outside, join(cwd, 'out'));
  await symlink(join(outside, 'keep.txt'), join(cwd, 'keep-link.txt'));
  await writeFile(join(workspace, 'sibling.txt'), 'beside the session');
  for (const path of ['../sibling.txt', '/etc/passwd', 'a/../../sibling.txt', './x']) {
    assert.equal((await entry.remove(path)).status, 400, path);
    assert.equal((await entry.rename(path, 'x')).status, 400, path);
    assert.equal((await entry.create(path, 'x', 'file')).status, 400, path);
  }
  // Through the symlinked folder: nothing created, renamed or deleted outside.
  assert.equal((await entry.create('out', 'new.txt', 'file')).status, 404);
  assert.equal((await entry.remove('out/keep.txt')).status, 404);
  assert.equal((await entry.rename('out/keep.txt', 'moved.txt')).status, 404);
  // The symlinks themselves are not entries of the tree.
  assert.equal((await entry.remove('keep-link.txt')).status, 404);
  assert.equal((await entry.rename('out', 'renamed')).status, 404);
  assert.deepEqual((await readdir(outside)).sort(), ['keep.txt']);
  assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'outside the workspace');
  assert.equal(await readFile(join(workspace, 'sibling.txt'), 'utf8'), 'beside the session');
  assert.ok((await lstat(join(cwd, 'out'))).isSymbolicLink());
});

test('only the host login reaches the route: no cookie or a step agent\'s bearer is 401; a deleted workspace is read only', linux, async t => {
  const { cwd, entry } = await setup(t);
  await writeFile(join(cwd, 'kept.txt'), 'kept');
  for (const headers of [{}, { authorization: 'Bearer synthetic-step-token' }] as Record<string, string>[]) {
    assert.equal((await entry.create('', 'step.txt', 'file', headers)).status, 401);
    assert.equal((await entry.rename('kept.txt', 'step.txt', headers)).status, 401);
    assert.equal((await entry.remove('kept.txt', headers)).status, 401);
  }
  assert.deepEqual(await readdir(cwd), ['kept.txt']);

  const history = await setup(t, { deleted: true });
  await writeFile(join(history.cwd, 'kept.txt'), 'kept');
  const refused = await history.entry.remove('kept.txt');
  assert.equal(refused.status, 409);
  assert.equal((await history.entry.create('', 'new.txt', 'file')).status, 409);
  assert.deepEqual(await readdir(history.cwd), ['kept.txt']);
});
