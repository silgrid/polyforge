// carries: packages/files/src/files.ts apps/workstation/service/station.ts
// The files panel's editor: GET file-preview names the whole file's version and whether the host may replace it, and
// PUT /api/sessions/<id>/file-text?path=<relative> replaces one existing UTF-8 text file under the session's working
// directory (files.ts writeSessionText): never a directory, a symlink, a special file, a binary or an oversized file or
// a path outside the directory; atomically (a new inode renamed over the old one) with the old mode and owner; and only
// while the file still has the version the editor read (If-Match), or whatever it has (If-Match: *).
// Run as root and as a user without privileges: `setpriv --reuid=65534 --regid=65534 --clear-groups
// --inh-caps=+dac_read_search --ambient-caps=+dac_read_search node --test test/file-edit.test.ts` (the capability only
// lets it read this checkout; write checks stay those of the user).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { chmod, chown, link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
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
const root = process.getuid?.() === 0;
const maxBytes = 256 * 1024;
const version = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

/** No session in these tests runs: the adapter only has to exist. */
const idle: Adapter = { available: async () => true, start: async () => { throw new Error('No runtime in the edit tests.'); } };

type Reply = { status: number; headers: IncomingHttpHeaders; body: Buffer; json: () => Record<string, unknown> };

async function setup(t: TestContext, { deleted = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-file-edit-'));
  t.after(async () => {
    // A user without privileges cannot empty the folders a test sealed (symlinks inside are not followed).
    if (!root) execFileSync('chmod', ['-R', 'u+rwX', dir]);
    await rm(dir, { recursive: true, force: true });
  });
  const workspace = join(dir, 'work');
  const state = join(dir, 'state');
  const cwd = join(workspace, 'project');
  await mkdir(cwd, { recursive: true });
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(dir, 'absent-pf') });
  const registry = (gone: boolean) => writeFile(join(state, 'workspaces.json'), JSON.stringify({ version: 1,
    workspaces: gone ? [] : [{ path: cwd, name: 'project', addedAt: '2026-12-04T00:00:00.000Z' }],
    ...gone && { deleted: [{ path: cwd, name: 'project', deletedAt: '2026-12-04T01:00:00.000Z' }] } }), { mode: 0o600 });
  await registry(false);
  const start = async () => {
    const station = createStation(config, { pi: idle, claude: idle });
    station.server.listen(0, '127.0.0.1');
    await once(station.server, 'listening');
    return { station, port: (station.server.address() as AddressInfo).port };
  };
  let { station, port } = await start();
  t.after(() => station.close());
  const fetchAll = (path: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}) =>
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
    // The owner deleted the workspace (its folder stays here): the session is read-only history.
    await station.close();
    await registry(true);
    ({ station, port } = await start());
    cookie = await login();
  }
  const url = (route: string, path: string, session = id) => `/api/sessions/${session}/${route}?path=${encodeURIComponent(path)}`;
  const preview = (path: string) => fetchAll(url('file-preview', path), { headers: { cookie } });
  /** A save as the editor sends it: the text, the version it read (`*` for 「仍然覆盖」), same origin. */
  const save = (path: string, text: string | Buffer, match: string | undefined, headers: Record<string, string> = {}) =>
    fetchAll(url('file-text', path), { method: 'PUT', body: text, headers: { cookie, origin, 'content-type': 'text/plain; charset=utf-8',
      ...match !== undefined && { 'if-match': match === '*' ? '*' : `"${match}"` }, ...headers } });
  return { dir, workspace, cwd, id, cookie, url, fetchAll, preview, save };
}

/** The entries of a directory other than `keep`: a save leaves no temporary file behind. */
async function leftovers(dir: string, ...keep: string[]) {
  return (await readdir(dir)).filter(name => !keep.includes(name));
}

test('a preview of a whole file names its version and whether the host may replace it', linux, async t => {
  const { cwd, preview } = await setup(t);
  const text = '\uFEFF第一行\r\nsecond\tline\n';
  await writeFile(join(cwd, 'notes.md'), text);
  await writeFile(join(cwd, 'empty.txt'), '');
  await writeFile(join(cwd, 'large.txt'), 'a'.repeat(maxBytes + 1));
  await writeFile(join(cwd, 'locked.txt'), 'read only', { mode: 0o444 });
  await chmod(join(cwd, 'locked.txt'), 0o444);
  await writeFile(join(cwd, 'twin.txt'), 'two names');
  await link(join(cwd, 'twin.txt'), join(cwd, 'twin-link.txt'));
  await mkdir(join(cwd, 'sealed'));
  await writeFile(join(cwd, 'sealed', 'inner.txt'), 'in a folder the host cannot write');
  await chmod(join(cwd, 'sealed'), 0o555);

  const whole = await preview('notes.md');
  assert.equal(whole.status, 200);
  assert.deepEqual(whole.json(), { path: 'notes.md', text, truncated: false, size: Buffer.byteLength(text), version: version(text), writable: true });
  assert.deepEqual((await preview('empty.txt')).json(), { path: 'empty.txt', text: '', truncated: false, size: 0, version: version(''), writable: true });
  // Only part of the file is in hand: no version to edit it against.
  assert.deepEqual((await preview('large.txt')).json(), { path: 'large.txt', text: 'a'.repeat(maxBytes), truncated: true, size: maxBytes + 1 });
  // Root writes a file without write bits and in a folder without them; a user without privileges does not.
  assert.equal((await preview('locked.txt')).json().writable, root);
  assert.equal((await preview('sealed/inner.txt')).json().writable, root);
  // A replacement would leave the other name on the old text.
  assert.equal((await preview('twin.txt')).json().writable, false);
});

test('a save replaces the file atomically with the new text, keeping its mode, and answers the new version', linux, async t => {
  const { cwd, preview, save } = await setup(t);
  const target = join(cwd, 'script.sh');
  await writeFile(target, '#!/bin/sh\necho old\n');
  await chmod(target, 0o751);
  const before = await stat(target);
  const read = (await preview('script.sh')).json();
  // A reader that opened the old file keeps reading the old text: the save renames a new file over it.
  await using held = await fs.open(target, constants.O_RDONLY);
  const text = '#!/bin/sh\necho 新的\n';
  const reply = await save('script.sh', text, read.version as string);
  assert.equal(reply.status, 200, reply.body.toString());
  assert.deepEqual(reply.json(), { path: 'script.sh', version: version(text), size: Buffer.byteLength(text) });
  assert.equal(await readFile(target, 'utf8'), text);
  const after = await stat(target);
  assert.notEqual(after.ino, before.ino);
  assert.equal(after.mode & 0o7777, 0o751);
  assert.deepEqual([after.uid, after.gid], [before.uid, before.gid]);
  assert.equal((await held.readFile('utf8')), '#!/bin/sh\necho old\n');
  assert.deepEqual(await leftovers(cwd, 'script.sh'), []);
  // The answer's version is what the next preview reads, so the editor saves again without reading.
  assert.equal((await preview('script.sh')).json().version, version(text));
  const again = await save('script.sh', '', version(text));
  assert.equal(again.status, 200);
  assert.equal(await readFile(target, 'utf8'), '');
});

test('a save as root keeps the file\'s owner and group', { ...linux, skip: linux.skip || (!root && 'needs root to give a file to another user') }, async t => {
  const { cwd, preview, save } = await setup(t);
  const target = join(cwd, 'owned.txt');
  await writeFile(target, 'someone else\'s');
  await chown(target, 1234, 2345);
  await chmod(target, 0o640);
  const reply = await save('owned.txt', 'edited', (await preview('owned.txt')).json().version as string);
  assert.equal(reply.status, 200, reply.body.toString());
  const after = await stat(target);
  assert.deepEqual([after.uid, after.gid, after.mode & 0o7777], [1234, 2345, 0o640]);
});

test('a save against a version the file no longer has is refused with 412 and changes nothing; If-Match * overwrites', linux, async t => {
  const { cwd, preview, save } = await setup(t);
  const target = join(cwd, 'shared.txt');
  await writeFile(target, 'as the editor read it');
  const read = (await preview('shared.txt')).json().version as string;
  // The agent or a terminal writes the file meanwhile.
  await writeFile(target, 'written elsewhere');
  const stale = await save('shared.txt', 'the editor\'s text', read);
  assert.equal(stale.status, 412);
  assert.deepEqual(stale.json(), { error: 'Session file changed since it was read.' });
  assert.equal(await readFile(target, 'utf8'), 'written elsewhere');
  assert.deepEqual(await leftovers(cwd, 'shared.txt'), []);
  // 「仍然覆盖」.
  const forced = await save('shared.txt', 'the editor\'s text', '*');
  assert.equal(forced.status, 200);
  assert.equal(await readFile(target, 'utf8'), 'the editor\'s text');
});

test('a save refuses a change that lands while it writes, and removes its temporary file', linux, async t => {
  const { cwd, preview, save } = await setup(t);
  const target = join(cwd, 'racing.txt');
  await writeFile(target, 'before');
  const read = (await preview('racing.txt')).json().version as string;
  const originalOpen = fs.open;
  let raced = false;
  fs.open = async (...args: Parameters<typeof fs.open>) => {
    const file = await originalOpen(...args);
    // The temporary file is created exclusively: another writer changes the target right then.
    if (!raced && typeof args[1] === 'number' && (args[1] & constants.O_EXCL)) {
      raced = true;
      await writeFile(target, 'the agent was faster');
    }
    return file;
  };
  syncBuiltinESMExports();
  t.after(() => { fs.open = originalOpen; syncBuiltinESMExports(); });
  const reply = await save('racing.txt', 'the editor\'s text', read);
  assert.equal(raced, true);
  assert.equal(reply.status, 412);
  assert.equal(await readFile(target, 'utf8'), 'the agent was faster');
  assert.deepEqual(await leftovers(cwd, 'racing.txt'), []);
});

test('a save refuses paths, files and bodies it may not write, and leaves the files as they were', linux, async t => {
  const { dir, workspace, cwd, id, cookie, url, fetchAll, preview, save } = await setup(t);
  const outside = join(dir, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'secret.txt'), 'outside the session');
  await writeFile(join(workspace, 'sibling.txt'), 'beside the session');
  await writeFile(join(cwd, 'file.txt'), 'fixture');
  await writeFile(join(cwd, 'binary.bin'), Buffer.from([0x41, 0, 0x42]));
  await writeFile(join(cwd, 'invalid.txt'), Buffer.from([0xe2, 0x82]));
  await writeFile(join(cwd, 'large.txt'), 'a'.repeat(maxBytes + 1));
  await mkdir(join(cwd, 'folder'));
  await symlink(outside, join(cwd, 'outside-link'));
  await symlink(join(outside, 'secret.txt'), join(cwd, 'secret-link.txt'));
  await symlink(join(cwd, 'file.txt'), join(cwd, 'inner-link.txt'));
  await symlink('/dev/null', join(cwd, 'device-link'));
  execFileSync('mkfifo', [join(cwd, 'pipe')]);
  const current = version('fixture');

  for (const path of ['../sibling.txt', '../../outside/secret.txt', 'folder/../file.txt', join(outside, 'secret.txt'), '/etc/passwd',
    '.', '..', 'a//b', 'file.txt/', 'a\\b', 'C:/a', '\0', 'x'.repeat(256), `${'a/'.repeat(64)}b`, '']) {
    const reply = await save(path, 'text', '*');
    assert.equal(reply.status, 400, JSON.stringify(path));
    assert.doesNotMatch(reply.body.toString(), new RegExp(dir));
  }
  for (const path of ['folder', 'outside-link', 'outside-link/secret.txt', 'secret-link.txt', 'inner-link.txt', 'device-link', 'pipe',
    'missing.txt', 'folder/missing.txt']) {
    assert.equal((await save(path, 'text', '*')).status, 404, path);
  }
  // Only an existing text file within the cap is replaced: the editor never had a binary or a cut-off file whole.
  assert.equal((await save('binary.bin', 'text', '*')).status, 415);
  assert.equal((await save('invalid.txt', 'text', '*')).status, 415);
  assert.equal((await save('large.txt', 'text', '*')).status, 413);
  // The new text: UTF-8 without control characters (tab, LF and CR are text), at most 256 KiB.
  assert.equal((await save('file.txt', Buffer.from([0x61, 0xff]), current)).status, 415);
  assert.equal((await save('file.txt', 'nul\0byte', current)).status, 415);
  assert.equal((await save('file.txt', 'escape\x1b[0m', current)).status, 415);
  assert.equal((await save('file.txt', 'a'.repeat(maxBytes + 1), current)).status, 413);
  const chunked = await fetchAll(url('file-text', 'file.txt'), { method: 'PUT', body: 'a'.repeat(maxBytes + 1),
    headers: { cookie, origin, 'content-type': 'text/plain', 'if-match': `"${current}"`, 'transfer-encoding': 'chunked' } });
  assert.equal(chunked.status, 413);
  assert.equal((await save('file.txt', 'text', current, { 'content-type': 'application/octet-stream' })).status, 415);
  // A save names the version it replaces, or * to replace whatever is there.
  assert.equal((await save('file.txt', 'text', undefined)).status, 428);
  for (const match of ['abc', current, `W/"${current}"`, `"${current}", "${current}"`]) {
    assert.equal((await save('file.txt', 'text', undefined, { 'if-match': match })).status, 400, match);
  }
  assert.equal((await fetchAll(url('file-text', 'file.txt', 'missing'), { method: 'PUT', body: 'text',
    headers: { cookie, origin, 'content-type': 'text/plain', 'if-match': '*' } })).status, 404);
  for (const method of ['GET', 'POST', 'DELETE']) {
    assert.equal((await fetchAll(url('file-text', 'file.txt'), { method, headers: { cookie, origin } })).status, 405, method);
  }
  assert.equal(await readFile(join(cwd, 'file.txt'), 'utf8'), 'fixture');
  assert.equal(await readFile(join(outside, 'secret.txt'), 'utf8'), 'outside the session');
  assert.deepEqual((await readdir(cwd)).sort(), ['binary.bin', 'device-link', 'file.txt', 'folder', 'inner-link.txt', 'invalid.txt',
    'large.txt', 'outside-link', 'pipe', 'secret-link.txt']);
  assert.equal((await preview('file.txt')).json().version, current);
  // The session's directory replaced by a symlink to elsewhere: no longer authorized.
  await rename(cwd, join(workspace, 'moved'));
  await symlink(outside, cwd);
  await writeFile(join(outside, 'file.txt'), 'outside the session');
  const moved = await save('file.txt', 'text', '*');
  assert.equal(moved.status, 403);
  assert.equal(moved.body.toString().includes(dir), false);
  assert.equal(await readFile(join(outside, 'file.txt'), 'utf8'), 'outside the session');
});

test('a save refuses a file the host may not replace as it was: no write permission, a sealed folder, a second name', linux, async t => {
  const { cwd, save } = await setup(t);
  await writeFile(join(cwd, 'locked.txt'), 'read only');
  await chmod(join(cwd, 'locked.txt'), 0o444);
  await mkdir(join(cwd, 'sealed'));
  await writeFile(join(cwd, 'sealed', 'inner.txt'), 'sealed');
  await chmod(join(cwd, 'sealed'), 0o555);
  await writeFile(join(cwd, 'twin.txt'), 'two names');
  await link(join(cwd, 'twin.txt'), join(cwd, 'twin-link.txt'));

  const twin = await save('twin.txt', 'edited', '*');
  assert.equal(twin.status, 403);
  assert.equal(await readFile(join(cwd, 'twin-link.txt'), 'utf8'), 'two names');
  if (root) {
    // Root may write both; the mode stays as it was.
    assert.equal((await save('locked.txt', 'edited', '*')).status, 200);
    assert.equal((await stat(join(cwd, 'locked.txt'))).mode & 0o7777, 0o444);
    assert.equal((await save('sealed/inner.txt', 'edited', '*')).status, 200);
  } else {
    assert.equal((await save('locked.txt', 'edited', '*')).status, 403);
    assert.equal((await save('sealed/inner.txt', 'edited', '*')).status, 403);
    assert.equal(await readFile(join(cwd, 'locked.txt'), 'utf8'), 'read only');
    assert.equal(await readFile(join(cwd, 'sealed', 'inner.txt'), 'utf8'), 'sealed');
  }
  assert.deepEqual(await leftovers(join(cwd, 'sealed'), 'inner.txt'), []);
  assert.deepEqual(await leftovers(cwd, 'locked.txt', 'sealed', 'twin.txt', 'twin-link.txt'), []);
});

test('a save needs the host login and a same-origin request', linux, async t => {
  const { cwd, url, cookie, fetchAll } = await setup(t);
  await writeFile(join(cwd, 'file.txt'), 'fixture');
  const put = (headers: Record<string, string>) => fetchAll(url('file-text', 'file.txt'), { method: 'PUT', body: 'edited',
    headers: { 'content-type': 'text/plain', 'if-match': '*', ...headers } });
  const anonymous = await put({ origin });
  assert.equal(anonymous.status, 401);
  for (const headers of [{ origin: 'https://other.test' }, { 'sec-fetch-site': 'cross-site' }, { host: 'other.test' }] as Record<string, string>[]) {
    assert.equal((await put({ cookie, ...headers })).status, 403, JSON.stringify(headers));
  }
  assert.equal(await readFile(join(cwd, 'file.txt'), 'utf8'), 'fixture');
  assert.equal((await put({ cookie, origin })).status, 200);
});

test('a session of a deleted workspace previews its files read-only and refuses a save', linux, async t => {
  const { cwd, preview, save } = await setup(t, { deleted: true });
  await writeFile(join(cwd, 'file.txt'), 'history');
  assert.equal((await preview('file.txt')).json().writable, false);
  const reply = await save('file.txt', 'edited', '*');
  assert.equal(reply.status, 409);
  assert.equal(await readFile(join(cwd, 'file.txt'), 'utf8'), 'history');
});
