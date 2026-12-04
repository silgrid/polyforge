// carries: v0.3.0/workstation/service/import-v02-upload.ts v0.3.0/workstation/service/station.ts v0.3.0/workstation/service/session-skills.ts
// The sidebar workspace menu's 「导入」 and 「导出」 (lanes/D26-dist/MIG-UP/interface.md, 增量 2): the chunked, resumable
// upload of a v0.2 export package into <ws>/v02-import/ behind the host login, the whole-package sha256 check,
// import.json and the import token, the ordinary conversation the host opens for the import; the export kit download;
// the export conversation; the Bundle's import and export skills linked for the sessions.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter, RuntimeInput } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { HttpError, json } from '../http.ts';
import { conversationOptions, createImportV02Upload, exportMessage, exportTitle, importMessage, importTitle, maxPackageBytes } from '../import-v02-upload.ts';
import type { ImportV02Options } from '../import-v02-upload.ts';
import { linkSessionSkills, skillTargets } from '../session-skills.ts';
import { createStation } from '../station.ts';
import type { Harness, Session, SessionInitialOptions } from '../store.ts';

type Body = Record<string, any>;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** A package of `size` bytes whose content depends on `seed`. */
function pkg(size: number, seed = 1): Buffer {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + seed * 7) & 0xff;
  return bytes;
}

/** This Bundle's migrate-v02 (<release>/station/migrate-v02): the export script and the export skill, the kit's source. */
async function kitSource(root: string) {
  const kit = join(root, 'station', 'migrate-v02');
  await mkdir(join(kit, 'skills', 'export-v02'), { recursive: true });
  await writeFile(join(kit, 'export-v02.mjs'), '#!/usr/bin/env node\nconsole.log("export");\n');
  await writeFile(join(kit, 'skills', 'export-v02', 'SKILL.md'), '---\nname: export-v02\n---\nRun export-v02.mjs beside this file.\n');
  return kit;
}

/** The route on a plain HTTP server (the station's login check is outside it), a fake session store and registry. */
async function setup(t: TestContext, { harnesses = ['pi', 'claude'], disabled = false, defaults, root: given, ...overrides }:
  Partial<ImportV02Options> & { harnesses?: Harness[]; disabled?: boolean; defaults?: SessionInitialOptions; root?: string } = {}) {
  const root = given ?? await realpath(await mkdtemp(join(tmpdir(), 'pf-import-v02-')));
  if (!given) t.after(() => rm(root, { recursive: true, force: true }));
  const ws = join(root, 'work', 'alpha');
  const other = join(root, 'work', 'beta');
  const state = join(root, 'state');
  for (const dir of [ws, other, state]) await mkdir(dir, { recursive: true });
  const sessions: { session: Session; options?: SessionInitialOptions; prompts: string[] }[] = [];
  const route = createImportV02Upload({
    state,
    station: { host: '0.0.0.0', port: 30141, origin: new URL('http://127.0.0.1:4615') },
    workspaces: {
      registered: () => [{ path: ws, name: 'alpha' }, { path: other, name: 'beta' }],
      disabledAt: path => disabled && path === ws,
      scope: { pairs: async path => path === ws ? [{ workspace: ws, profile: 'default', project: 'polyforge' }] : [] },
    },
    store: {
      create(harness, cwd, options) {
        const session: Session = { id: `s${sessions.length + 1}`, harness, cwd, createdAt: Date.now(), inFlight: false };
        sessions.push({ session, options, prompts: [] });
        return session;
      },
      update(session, patch) { Object.assign(session, patch); },
    },
    available: async harness => harnesses.includes(harness),
    initialOptions: harness => harness === 'pi' ? defaults ?? { permissionProfile: 'confirm' } : undefined,
    prompt: (session, text) => { sessions.find(row => row.session === session)!.prompts.push(text); },
    ...overrides,
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://station.test');
    void route.handle(req, res, url, { token: 't', verify: () => {}, origin: new URL('http://station.test') })
      .then(done => { if (!done) json(res, 404, { error: 'Not found.' }); })
      .catch(error => {
        if (res.headersSent || res.destroyed) { res.destroy(); return; }
        if (error instanceof HttpError) json(res, error.status, { error: error.message, ...error.extra });
        else json(res, 500, { error: String(error) });
      });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + path, { method, headers: body === undefined || body instanceof Uint8Array ? headers
      : { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Body };
  };
  const list = async (workspace = ws) => (await call('GET', `/api/import-v02/uploads?workspace=${encodeURIComponent(workspace)}`)).body;
  const begin = (bytes: Buffer, extra: Body = {}) => call('POST', '/api/import-v02/uploads',
    { workspace: ws, name: 'pf-v02-export-20261203T100000Z-1a2b3c4d.tar.gz', size: bytes.length, lastModified: 1_764_000_000_000, ...extra });
  const put = (id: string, offset: number, bytes: Buffer) => call('PUT', `/api/import-v02/uploads/${id}`, new Uint8Array(bytes),
    { 'content-type': 'application/octet-stream', 'x-upload-offset': String(offset) });
  const complete = (id: string, digest: string) => call('POST', `/api/import-v02/uploads/${id}/complete`, { sha256: digest });
  /** Uploads `bytes` whole in chunks of `chunk` (resuming where the host is) and completes. */
  async function upload(bytes: Buffer, chunk = 64 * 1024, extra: Body = {}) {
    const started = await begin(bytes, extra);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const { id } = started.body.upload;
    for (let at = started.body.upload.received; at < bytes.length; at += chunk) {
      const sent = await put(id, at, bytes.subarray(at, Math.min(bytes.length, at + chunk)));
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
    }
    return complete(id, sha(bytes));
  }
  return { root, ws, other, state, sessions, call, list, begin, put, complete, upload, base };
}

test('a dropped chunk keeps what arrived; the upload resumes there and lands with import.json, the token and a conversation', async t => {
  const { ws, state, sessions, call, begin, put, complete, base } = await setup(t);
  const bytes = pkg(900 * 1024);
  const digest = sha(bytes);
  const pkg8 = digest.slice(0, 8);
  const started = await begin(bytes);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.resumed, false);
  const { id, chunkBytes } = started.body.upload;
  assert.match(id, /^[a-f0-9]{32}$/);
  assert.equal(chunkBytes, 8 * 1024 * 1024);
  assert.deepEqual({ ...started.body.upload, id: 'x', createdAt: 0 }, { id: 'x', workspace: ws, name: 'pf-v02-export-20261203T100000Z-1a2b3c4d.tar.gz',
    size: bytes.length, lastModified: 1_764_000_000_000, createdAt: 0, received: 0, chunkBytes });
  assert.equal((await put(id, 0, bytes.subarray(0, 100 * 1024))).body.upload.received, 100 * 1024);

  // The network drops in the middle of the next chunk: the bytes that reached the host stay written.
  const dropped = request({ host: '127.0.0.1', port: Number(new URL(base).port), method: 'PUT', path: `/api/import-v02/uploads/${id}`, headers: {
    'content-type': 'application/octet-stream', 'x-upload-offset': String(100 * 1024), 'content-length': String(500 * 1024) } });
  dropped.on('error', () => undefined);
  dropped.write(bytes.subarray(100 * 1024, 300 * 1024));
  await delay(200);
  dropped.destroy();
  let received = 0;
  for (let i = 0; i < 100; i++) {
    received = (await call('GET', `/api/import-v02/uploads/${id}`)).body.upload.received;
    // A chunk is refused while the dropped one still holds the upload ('busy'); an empty one at the bytes on disk passes.
    if ((await put(id, received, Buffer.alloc(0))).status === 200) break;
    await delay(20);
  }
  assert.ok(received > 100 * 1024 && received <= 300 * 1024, `received ${received}`);
  assert.equal((await put(id, received, bytes.subarray(received))).body.upload.received, bytes.length);

  const done = await complete(id, digest);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.duplicate, false);
  const packagePath = `v02-import/${pkg8}/package/pf-v02-export-20261203T100000Z-1a2b3c4d.tar.gz`;
  assert.deepEqual(done.body.import, { importId: digest, dir: `v02-import/${pkg8}`, importJson: `v02-import/${pkg8}/import.json`,
    package: { path: packagePath, name: 'pf-v02-export-20261203T100000Z-1a2b3c4d.tar.gz', size: bytes.length, sha256: digest } });
  assert.deepEqual(done.body.session, { id: 's1', title: `导入 v0.2 数据 · ${pkg8}`, harness: 'pi' });

  // On disk: the package in its own directory, no partial file left, import.json as interface.md §2 says.
  assert.deepEqual(readdirSync(join(ws, 'v02-import')), [pkg8]);
  assert.deepEqual(readdirSync(join(ws, 'v02-import', pkg8)).sort(), ['import.json', 'package']);
  assert.ok(readFileSync(join(ws, packagePath)).equals(bytes));
  const record = JSON.parse(readFileSync(join(ws, 'v02-import', pkg8, 'import.json'), 'utf8'));
  const tokenPath = join(state, 'imports', digest, 'token');
  assert.deepEqual({ ...record, createdAt: 'x' }, { format: 'pf-v02-import/1', importId: digest, createdAt: 'x',
    workspace: { path: ws, name: 'alpha' }, bindings: [{ profile: 'default', project: 'polyforge' }], dir: `v02-import/${pkg8}`,
    package: { path: packagePath, name: 'pf-v02-export-20261203T100000Z-1a2b3c4d.tar.gz', size: bytes.length, sha256: digest }, token: tokenPath });
  // The token as V-SESS issues it (MIG-VSESS/interface.md §1).
  const token = JSON.parse(readFileSync(tokenPath, 'utf8'));
  assert.deepEqual({ ...token, token: 'x', expiresAt: 0 }, { version: 1, importId: digest, token: 'x', url: 'http://127.0.0.1:30141',
    host: '127.0.0.1:4615', workspace: ws, expiresAt: 0 });
  assert.equal(statSync(tokenPath).mode & 0o777, 0o600);

  // The conversation: an ordinary session in the workspace, the default harness and options, the first message.
  assert.equal(sessions.length, 1);
  assert.deepEqual([sessions[0].session.cwd, sessions[0].session.harness, sessions[0].session.title], [ws, 'pi', importTitle(pkg8)]);
  assert.deepEqual(sessions[0].options, { permissionProfile: 'confirm' });
  assert.deepEqual(sessions[0].prompts, [importMessage(pkg8)]);
  assert.equal(importMessage(pkg8), `用 import-v02 skill 导入 v02-import/${pkg8}/import.json`);
  assert.equal((await call('GET', `/api/import-v02/uploads/${id}`)).status, 404);
});

test('choosing the same file again (a reload) resumes its upload; another file starts its own; both are listed and one can be dropped', async t => {
  const { ws, call, list, begin, put } = await setup(t);
  const bytes = pkg(200 * 1024);
  const first = await begin(bytes);
  await put(first.body.upload.id, 0, bytes.subarray(0, 70 * 1024));
  const again = await begin(bytes);
  assert.equal(again.body.resumed, true);
  assert.equal(again.body.upload.id, first.body.upload.id);
  assert.equal(again.body.upload.received, 70 * 1024);
  const changed = await begin(bytes, { lastModified: 1_764_000_000_001 });
  assert.equal(changed.body.resumed, false);
  assert.notEqual(changed.body.upload.id, first.body.upload.id);
  const listed = await list();
  assert.deepEqual(listed.limits, { maxBytes: maxPackageBytes, chunkBytes: 8 * 1024 * 1024 });
  assert.equal(listed.kit, null);
  assert.deepEqual(listed.uploads.map((row: Body) => [row.id, row.received]), [[first.body.upload.id, 70 * 1024], [changed.body.upload.id, 0]]);
  assert.equal((await call('DELETE', `/api/import-v02/uploads/${changed.body.upload.id}`)).status, 200);
  assert.deepEqual((await list()).uploads.map((row: Body) => row.id), [first.body.upload.id]);
  assert.deepEqual(readdirSync(join(ws, 'v02-import')).sort(), [`.part-${first.body.upload.id}`, `.part-${first.body.upload.id}.json`]);
});

test('the host restarting in the middle of an upload: the same file resumes from the bytes on disk', async t => {
  const first = await setup(t);
  const bytes = pkg(300 * 1024, 2);
  const started = await first.begin(bytes);
  await first.put(started.body.upload.id, 0, bytes.subarray(0, 120 * 1024));
  // A new service on the same state and workspaces (its in-memory hash is gone: completion reads the file).
  const second = await setup(t, { root: first.root });
  const resumed = await second.begin(bytes);
  assert.deepEqual([resumed.body.resumed, resumed.body.upload.received], [true, 120 * 1024]);
  await second.put(started.body.upload.id, 120 * 1024, bytes.subarray(120 * 1024));
  const done = await second.complete(started.body.upload.id, sha(bytes));
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.import.importId, sha(bytes));
});

test('a chunk at the wrong offset, past the end or over the chunk size is refused and writes nothing', async t => {
  const { ws, begin, put, complete, base } = await setup(t);
  const bytes = pkg(100 * 1024);
  const { id } = (await begin(bytes)).body.upload;
  await put(id, 0, bytes.subarray(0, 10));
  const behind = await put(id, 0, bytes.subarray(0, 10));
  assert.deepEqual([behind.status, behind.body.code, behind.body.received], [409, 'offset-mismatch', 10]);
  assert.equal((await put(id, 20, bytes.subarray(20, 30))).body.code, 'offset-mismatch');
  assert.equal((await put(id, 10, Buffer.concat([bytes.subarray(10), Buffer.alloc(1)]))).status, 400);
  const huge = await new Promise<number>((resolve, reject) => {
    const req = request(`${base}/api/import-v02/uploads/${id}`, { method: 'PUT', headers: {
      'content-type': 'application/octet-stream', 'x-upload-offset': '10', 'content-length': String(8 * 1024 * 1024 + 1) } },
    res => { res.resume(); resolve(res.statusCode!); });
    req.on('error', reject);
    req.write(Buffer.alloc(1024));
  });
  assert.equal(huge, 413);
  assert.equal(statSync(join(ws, 'v02-import', `.part-${id}`)).size, 10);
  const early = await complete(id, sha(bytes));
  assert.deepEqual([early.status, early.body.code, early.body.received], [409, 'incomplete', 10]);
});

test('a package whose sha256 does not match is refused and its partial upload dropped; no import, no conversation', async t => {
  const { ws, sessions, begin, put, complete } = await setup(t);
  const bytes = pkg(50 * 1024);
  const { id } = (await begin(bytes)).body.upload;
  await put(id, 0, bytes);
  const wrong = await complete(id, sha(Buffer.from('another package')));
  assert.deepEqual([wrong.status, wrong.body.code], [422, 'sha-mismatch']);
  assert.match(wrong.body.error, /校验失败/);
  assert.deepEqual(readdirSync(join(ws, 'v02-import')), []);
  assert.equal(sessions.length, 0);
  assert.equal((await complete(id, sha(bytes))).status, 404);
  assert.equal((await complete(id, 'not-a-digest')).status, 400);
});

test('the same package uploaded again keeps one copy, issues a new token and opens another conversation', async t => {
  const { ws, state, sessions, upload } = await setup(t);
  const bytes = pkg(120 * 1024, 3);
  const digest = sha(bytes);
  const pkg8 = digest.slice(0, 8);
  assert.equal((await upload(bytes)).body.duplicate, false);
  const token = JSON.parse(readFileSync(join(state, 'imports', digest, 'token'), 'utf8')).token;
  const record = JSON.parse(readFileSync(join(ws, 'v02-import', pkg8, 'import.json'), 'utf8'));
  const second = await upload(bytes, 50 * 1024, { name: 'copy.tar.gz', lastModified: 5 });
  assert.equal(second.body.duplicate, true);
  assert.equal(second.body.import.package.path, record.package.path);
  assert.deepEqual(readdirSync(join(ws, 'v02-import')), [pkg8]);
  assert.deepEqual(readdirSync(join(ws, 'v02-import', pkg8, 'package')), ['pf-v02-export-20261203T100000Z-1a2b3c4d.tar.gz']);
  // V-SESS: issuing again replaces the token (the old one stops working).
  assert.notEqual(JSON.parse(readFileSync(join(state, 'imports', digest, 'token'), 'utf8')).token, token);
  assert.equal(JSON.parse(readFileSync(join(ws, 'v02-import', pkg8, 'import.json'), 'utf8')).createdAt, record.createdAt);
  assert.deepEqual(sessions.map(row => row.prompts), [[importMessage(pkg8)], [importMessage(pkg8)]]);
  // The package was deleted by hand: the next upload puts it back under its own name; import.json keeps its first time.
  await rm(join(ws, 'v02-import', pkg8, 'package'), { recursive: true });
  const third = await upload(bytes, 120 * 1024, { name: 'again.tar.gz', lastModified: 6 });
  assert.equal(third.body.import.package.path, `v02-import/${pkg8}/package/again.tar.gz`);
  assert.ok(readFileSync(join(ws, 'v02-import', pkg8, 'package', 'again.tar.gz')).equals(bytes));
  assert.equal(JSON.parse(readFileSync(join(ws, 'v02-import', pkg8, 'import.json'), 'utf8')).createdAt, record.createdAt);
  assert.equal(sessions.length, 3);
});

test('another package already holding the directory of the same first 8 hex digits is refused', async t => {
  const { ws, sessions, upload } = await setup(t);
  const bytes = pkg(10 * 1024, 4);
  const pkg8 = sha(bytes).slice(0, 8);
  await mkdir(join(ws, 'v02-import', pkg8), { recursive: true });
  await writeFile(join(ws, 'v02-import', pkg8, 'import.json'), JSON.stringify({ format: 'pf-v02-import/1', importId: pkg8 + 'f'.repeat(56) }));
  const refused = await upload(bytes);
  assert.deepEqual([refused.status, refused.body.code], [409, 'conflict']);
  assert.equal(sessions.length, 0);
});

test('limits: too large, not enough disk, an unregistered or disabled workspace, and a v02-import that is not a directory', async t => {
  const { other, root, begin, call } = await setup(t, { freeBytes: async () => 3 * 1024 ** 3 });
  const tooLarge = await begin(Buffer.alloc(0), { size: maxPackageBytes + 1 });
  assert.deepEqual([tooLarge.status, tooLarge.body.code], [413, 'too-large']);
  // 1.5 GiB needs 1.5 (upload) + 1.5 (import) + 1 GiB headroom: more than the 3 GiB free.
  const noSpace = await begin(Buffer.alloc(0), { size: 1.5 * 1024 ** 3 });
  assert.deepEqual([noSpace.status, noSpace.body.code], [507, 'no-space']);
  assert.match(noSpace.body.error, /磁盘空间不足/);
  assert.equal((await begin(Buffer.alloc(0), { size: 512 * 1024 ** 2 })).status, 200);
  assert.equal((await begin(Buffer.alloc(0), { size: 10, workspace: join(root, 'elsewhere') })).body.code, 'workspace-missing');
  assert.equal((await begin(Buffer.alloc(0), { size: 0 })).status, 400);
  assert.equal((await begin(Buffer.alloc(0), { size: 10, name: 'a/b' })).status, 400);
  assert.equal((await call('GET', '/api/import-v02/uploads')).status, 404);
  await symlink(join(root, 'state'), join(other, 'v02-import'));
  assert.equal((await begin(Buffer.alloc(0), { size: 10, workspace: other })).status, 409);
  assert.deepEqual(readdirSync(join(root, 'state')), []);
  const off = await setup(t, { disabled: true });
  const refused = await off.begin(pkg(10));
  assert.deepEqual([refused.status, refused.body.code], [409, 'workspace-disabled']);
});

test('without any harness the package and import.json stay and the completion says why; restricted profiles become confirm', async t => {
  const { ws, upload } = await setup(t, { harnesses: [] });
  const bytes = pkg(4096, 5);
  const done = await upload(bytes);
  assert.equal(done.status, 200);
  assert.match(done.body.session.error, /没有可用的 Harness/);
  assert.ok(existsSync(join(ws, 'v02-import', sha(bytes).slice(0, 8), 'import.json')));
  const claudeOnly = await setup(t, { harnesses: ['claude'] });
  assert.equal((await claudeOnly.upload(pkg(4096, 6))).body.session.harness, 'claude');
  assert.equal(claudeOnly.sessions[0].options, undefined);
  const restricted = await setup(t, { defaults: { permissionProfile: 'workspace', requested: { model: { provider: 'p', id: 'm' } } } as never });
  await restricted.upload(pkg(4096, 7));
  assert.deepEqual(restricted.sessions[0].options, { permissionProfile: 'confirm', requested: { model: { provider: 'p', id: 'm' } } });
  assert.deepEqual(conversationOptions({ permissionProfile: 'read-only' }), { permissionProfile: 'confirm' });
  assert.equal(conversationOptions(undefined), undefined);
});

test('the export kit: the Bundle\'s script and skill as export-v02/ in a tar.gz, its sha256 in the list and in a header', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-import-v02-kit-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const kit = await kitSource(root);
  const { list, base, call } = await setup(t, { kit });
  const response = await fetch(`${base}/api/import-v02/kit`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/gzip');
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="export-v02-kit.tar.gz"');
  const body = Buffer.from(await response.arrayBuffer());
  assert.equal(response.headers.get('x-kit-sha256'), sha(body));
  assert.deepEqual((await list()).kit, { file: 'export-v02-kit.tar.gz', size: body.length, sha256: sha(body),
    dirs: ['/root/.pi/agent/skills', '/root/.claude/skills'] });
  // GNU tar (as in the v0.2.4 image) unpacks exactly the two files under export-v02/; the bytes are the same every time.
  const out = join(root, 'out');
  await mkdir(out);
  writeFileSync(join(root, 'kit.tar.gz'), body);
  execFileSync('tar', ['-xzf', join(root, 'kit.tar.gz'), '-C', out]);
  assert.deepEqual(readdirSync(join(out, 'export-v02')).sort(), ['SKILL.md', 'export-v02.mjs']);
  assert.equal(readFileSync(join(out, 'export-v02', 'export-v02.mjs'), 'utf8'), readFileSync(join(kit, 'export-v02.mjs'), 'utf8'));
  assert.equal(readFileSync(join(out, 'export-v02', 'SKILL.md'), 'utf8'), readFileSync(join(kit, 'skills', 'export-v02', 'SKILL.md'), 'utf8'));
  assert.equal(sha(Buffer.from(await (await fetch(`${base}/api/import-v02/kit`)).arrayBuffer())), sha(body));
  assert.equal((await call('POST', '/api/import-v02/kit', {})).status, 405);
  // A service without the Bundle's files (run from source): no kit.
  const bare = await setup(t);
  assert.equal((await bare.call('GET', '/api/import-v02/kit')).body.code, 'kit-missing');
});

test('「导出」 opens an ordinary conversation in the workspace whose first message runs the export skill', async t => {
  const { ws, sessions, call } = await setup(t);
  const done = await call('POST', '/api/import-v02/export', { workspace: ws });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body.session, { id: 's1', title: '导出数据 · alpha', harness: 'pi' });
  assert.deepEqual([sessions[0].session.cwd, sessions[0].session.title, sessions[0].options], [ws, exportTitle('alpha'), { permissionProfile: 'confirm' }]);
  assert.deepEqual(sessions[0].prompts, [exportMessage(ws)]);
  assert.equal(exportMessage(ws), `用 export-v02 skill 导出当前工作空间 ${ws}`);
  assert.equal((await call('POST', '/api/import-v02/export', { workspace: '/elsewhere' })).body.code, 'workspace-missing');
  assert.equal((await call('POST', '/api/import-v02/export', { workspace: ws, extra: 1 })).status, 400);
  const none = await setup(t, { harnesses: [] });
  const refused = await none.call('POST', '/api/import-v02/export', { workspace: none.ws });
  assert.deepEqual([refused.status, refused.body.code], [503, 'no-harness']);
  const off = await setup(t, { disabled: true });
  assert.equal((await off.call('POST', '/api/import-v02/export', { workspace: off.ws })).body.code, 'workspace-disabled');
});

test('the Bundle\'s import-v02 and export-v02 skills are linked for Claude and Pi beside the polyforge skill, and left out when absent', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-import-v02-skill-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const station = join(root, 'state', 'components', 'releases', '11111111-1111-4111-8111-111111111111', 'station');
  for (const dir of ['skills/polyforge', 'skills/import-v02', 'migrate-v02/skills/export-v02']) {
    await mkdir(join(station, dir), { recursive: true });
    await writeFile(join(station, dir, 'SKILL.md'), `---\nname: ${dir.split('/').at(-1)}\n---\n`);
  }
  await mkdir(home);
  const links = await linkSessionSkills({ skill: join(station, 'skills', 'polyforge'), home });
  assert.deepEqual(links, [...skillTargets(home), ...skillTargets(home, 'import-v02'), ...skillTargets(home, 'export-v02')]
    .map(target => ({ target, outcome: 'linked' })));
  for (const target of skillTargets(home, 'import-v02')) assert.equal(await readlink(target), join(station, 'skills', 'import-v02'));
  for (const target of skillTargets(home, 'export-v02')) assert.equal(await readlink(target), join(station, 'migrate-v02', 'skills', 'export-v02'));
  // A second start changes nothing; a release without the two links only the polyforge skill.
  assert.deepEqual((await linkSessionSkills({ skill: join(station, 'skills', 'polyforge'), home })).map(link => link.outcome), Array(6).fill('current'));
  await rm(join(station, 'skills', 'import-v02'), { recursive: true });
  await rm(join(station, 'migrate-v02'), { recursive: true });
  assert.deepEqual((await linkSessionSkills({ skill: join(station, 'skills', 'polyforge'), home })).map(link => link.target), skillTargets(home));
});

// ── through the station: the registration line, the login for every route, the session list ──

function fakeAdapter() {
  const prompts: string[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start(input: RuntimeInput) {
      return {
        async prompt(text: string) {
          prompts.push(text);
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: text } });
          input.onEvent({ type: 'agent_settled' });
        },
        async deliver() {}, async abort() {}, async answer() {}, close() {},
      };
    },
  };
  return { adapter, prompts };
}

test('through the station: every route needs the login; the import and export conversations are in the session list', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-import-v02-station-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  const state = join(root, 'state');
  const ws = join(workspace, 'alpha');
  await mkdir(ws, { recursive: true });
  await mkdir(state);
  await writeFile(join(state, 'workspaces.json'), JSON.stringify({ version: 1,
    workspaces: [{ path: ws, name: 'alpha', addedAt: '2026-12-03T00:00:00.000Z' }] }), { mode: 0o600 });
  const origin = 'http://127.0.0.1:30199';
  const config = readConfig({ PF_STATION_PASSWORD: 'fixture only', PF_STATION_ORIGIN: origin, PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  const { adapter, prompts } = fakeAdapter();
  const station = createStation(config, { pi: adapter, claude: adapter });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  const base = `http://127.0.0.1:${(station.server.address() as AddressInfo).port}`;
  // Node's fetch forbids setting Host; the station answers by Host, so send through node:http.
  const raw = (method: string, path: string, headers: Record<string, string>, body?: Buffer | string) =>
    new Promise<{ status: number; body: Body; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
      const req = request(base + path, { method, headers: { host: '127.0.0.1:30199', origin, ...headers } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
      });
      req.on('error', reject);
      req.end(body);
    });
  const bytes = pkg(30 * 1024, 7);
  const start = JSON.stringify({ workspace: ws, name: 'export.tar.gz', size: bytes.length, lastModified: 1 });
  const json = { 'content-type': 'application/json' };
  assert.equal((await raw('POST', '/api/import-v02/uploads', json, start)).status, 401);
  assert.equal((await raw('GET', '/api/import-v02/kit', {})).status, 401);
  assert.equal((await raw('POST', '/api/import-v02/export', json, JSON.stringify({ workspace: ws }))).status, 401);
  const login = await raw('POST', '/api/web-auth', json, JSON.stringify({ password: 'fixture only' }));
  const cookie = String(login.headers['set-cookie']).split(';', 1)[0];
  const begun = await raw('POST', '/api/import-v02/uploads', { ...json, cookie }, start);
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  const { id } = begun.body.upload;
  const sent = await raw('PUT', `/api/import-v02/uploads/${id}`, { cookie, 'content-type': 'application/octet-stream', 'x-upload-offset': '0' }, bytes);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const done = await raw('POST', `/api/import-v02/uploads/${id}/complete`, { ...json, cookie }, JSON.stringify({ sha256: sha(bytes) }));
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const pkg8 = sha(bytes).slice(0, 8);
  // pf cannot be read in this test: the bindings are unknown, not empty. Run from source, the station has no kit.
  assert.equal(JSON.parse(readFileSync(join(ws, 'v02-import', pkg8, 'import.json'), 'utf8')).bindings, null);
  assert.equal((await raw('GET', '/api/import-v02/kit', { cookie })).body.code, 'kit-missing');
  const exported = await raw('POST', '/api/import-v02/export', { ...json, cookie }, JSON.stringify({ workspace: ws }));
  assert.equal(exported.status, 200, JSON.stringify(exported.body));
  for (let i = 0; i < 100 && prompts.length < 2; i++) await delay(20);
  const listed = (await raw('GET', '/api/sessions', { cookie })).body;
  const row = (id: string) => listed.sessions.find((item: Body) => item.id === id);
  assert.deepEqual([row(done.body.session.id)?.name, row(done.body.session.id)?.workspace], [`导入 v0.2 数据 · ${pkg8}`, ws]);
  assert.deepEqual([row(exported.body.session.id)?.name, row(exported.body.session.id)?.workspace], ['导出数据 · alpha', ws]);
  assert.deepEqual(prompts.sort(), [`用 export-v02 skill 导出当前工作空间 ${ws}`, `用 import-v02 skill 导入 v02-import/${pkg8}/import.json`]);
});
