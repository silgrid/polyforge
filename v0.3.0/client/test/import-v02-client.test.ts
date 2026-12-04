// carries: v0.3.0/client/src/renderer/settings/import-v02-client.ts, v0.3.0/workstation/service/import-v02-upload.ts
// The 「导入」 dialog's upload driver against the real route: the incremental sha256 (a page served over plain HTTP has no
// crypto.subtle), chunks sized to the measured speed, a dropped connection resumed from the host's bytes, a reload
// resumed from a partial upload, cancelling, and the host's refusals.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Sha256, UploadError, uploadPackage } from '../src/renderer/settings/import-v02-client.ts';
import type { UploadProgress } from '../src/renderer/settings/import-v02-client.ts';
import { HttpError } from '../../workstation/service/http.ts';
import { createImportV02Upload } from '../../workstation/service/import-v02-upload.ts';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

test('Sha256 matches node:crypto for every length around the block edges and for data fed in odd pieces', () => {
  for (const length of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 100_003]) {
    const bytes = randomBytes(length);
    assert.equal(new Sha256().update(bytes).digest(), sha(bytes), `length ${length}`);
    const pieces = new Sha256();
    for (let at = 0; at < length;) {
      const step = 1 + (at * 7919) % 97;
      pieces.update(bytes.subarray(at, at + step));
      at += step;
    }
    assert.equal(pieces.digest(), sha(bytes), `pieces of ${length}`);
  }
  assert.equal(new Sha256().update(new TextEncoder().encode('abc')).digest(), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

/** The real route on a local server; `plan.dropAt = n` makes the n-th PUT lose its connection after 64 KiB reached the host. */
async function host(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-import-v02-client-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ws = join(root, 'work');
  await mkdir(ws);
  await mkdir(join(root, 'state'));
  const route = createImportV02Upload({
    state: join(root, 'state'), station: { host: '127.0.0.1', port: 30141, origin: new URL('http://127.0.0.1:4615') },
    workspaces: { registered: () => [{ path: ws, name: 'work' }], disabledAt: () => false, scope: { pairs: async () => [] } },
    store: { create: (harness, cwd) => ({ id: 's1', harness, cwd, createdAt: 0, inFlight: false }), update: () => {} },
    available: async harness => harness === 'pi', initialOptions: () => undefined, prompt: () => {},
  });
  const plan = { dropAt: 0, puts: 0 };
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://station.test');
    void route.handle(req, res, url, { token: 't', verify: () => {}, origin: new URL('http://station.test') })
      .then(done => { if (!done) res.writeHead(404).end('{}'); })
      .catch(error => {
        if (res.headersSent || res.destroyed) { res.destroy(); return; }
        res.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: error.message, ...(error instanceof HttpError ? error.extra : {}) }));
      });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = async (path: string, init?: RequestInit) => {
    if (init?.method === 'PUT' && ++plan.puts === plan.dropAt) {
      // Part of the chunk reaches the host, then the connection breaks: fetch fails as on a network drop.
      const body = init.body as Uint8Array;
      await new Promise<void>(resolve => {
        const req = request(base + path, { method: 'PUT', headers: { ...init.headers as Record<string, string>, 'content-length': String(body.length) } });
        req.on('error', () => undefined);
        req.write(body.subarray(0, 64 * 1024), () => setTimeout(() => { req.destroy(); resolve(); }, 50));
      });
      throw new TypeError('fetch failed');
    }
    return fetch(base + path, init);
  };
  return { ws, plan, send, base };
}

test('uploads in chunks, survives a dropped connection by resuming from the host\'s bytes, and completes with the right sha256', async t => {
  const { ws, plan, send } = await host(t);
  const bytes = randomBytes(3 * 1024 * 1024 + 12345);
  const file = new File([bytes], 'pf-v02-export.tar.gz', { lastModified: 1_764_000_000_000 });
  const seen: UploadProgress[] = [];
  plan.dropAt = 2;
  const done = await uploadPackage({ file, workspace: ws, send, onProgress: progress => seen.push(progress), sleep: async () => {} });
  assert.equal(done.import.importId, sha(bytes));
  assert.equal(done.import.package.size, bytes.length);
  assert.deepEqual(done.session, { id: 's1', title: `导入 v0.2 数据 · ${sha(bytes).slice(0, 8)}`, harness: 'pi' });
  assert.ok(seen.some(progress => progress.phase === 'retrying'), 'the drop is reported');
  assert.equal(seen.at(-1)?.phase, 'verifying');
  const uploaded = seen.filter(progress => progress.phase === 'uploading').map(progress => progress.done);
  assert.deepEqual(uploaded, [...uploaded].sort((a, b) => a - b));
  assert.equal(uploaded.at(-1), bytes.length);
});

test('a reload resumes: the same file picks up the host\'s partial upload, hashing the part already there first', async t => {
  const { ws, send } = await host(t);
  const bytes = randomBytes(2 * 1024 * 1024);
  const file = new File([bytes], 'pf-v02-export.tar.gz', { lastModified: 7 });
  // A first page sent 700 KiB, then went away.
  const begun = await (await send('/api/import-v02/uploads', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspace: ws, name: file.name, size: file.size, lastModified: 7 }) })).json();
  await send(`/api/import-v02/uploads/${begun.upload.id}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream',
    'x-upload-offset': '0' }, body: bytes.subarray(0, 700 * 1024) });
  const seen: UploadProgress[] = [];
  const done = await uploadPackage({ file, workspace: ws, send, onProgress: progress => seen.push(progress), sleep: async () => {} });
  assert.equal(done.import.importId, sha(bytes));
  assert.deepEqual(seen.find(progress => progress.phase === 'hashing'), { phase: 'hashing', done: 700 * 1024, total: 700 * 1024 });
  assert.equal(seen.find(progress => progress.phase === 'uploading')!.done > 700 * 1024, true);
});

test('cancelling stops between chunks and drops the partial upload; a refusal comes back as an UploadError with its code', async t => {
  const { ws, send } = await host(t);
  const bytes = randomBytes(2 * 1024 * 1024);
  const file = new File([bytes], 'big.tar.gz', { lastModified: 1 });
  const controller = new AbortController();
  await assert.rejects(uploadPackage({ file, workspace: ws, send, signal: controller.signal, sleep: async () => {},
    onProgress: progress => { if (progress.phase === 'uploading') controller.abort(); } }), { name: 'AbortError' });
  assert.deepEqual(await readdir(join(ws, 'v02-import')), []);
  const refused = await uploadPackage({ file, workspace: '/elsewhere', send, sleep: async () => {} }).catch(error => error);
  assert.ok(refused instanceof UploadError);
  assert.deepEqual([refused.status, refused.code], [404, 'workspace-missing']);
  assert.equal(refused.message, '工作空间未登记。');
});

test('a reply cut off mid-body is a network failure too: the upload checks the host\'s bytes and goes on', async t => {
  const { ws, send } = await host(t);
  const bytes = randomBytes(2 * 1024 * 1024);
  const file = new File([bytes], 'cut.tar.gz', { lastModified: 3 });
  let cut = false;
  const cutting = async (path: string, init?: RequestInit) => {
    const response = await send(path, init);
    if (init?.method !== 'PUT' || cut) return response;
    cut = true;
    // The chunk reached the host; its answer breaks after the headers.
    await response.arrayBuffer();
    const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')); controller.error(new TypeError('terminated')); } });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const seen: UploadProgress[] = [];
  const done = await uploadPackage({ file, workspace: ws, send: cutting, onProgress: progress => seen.push(progress), sleep: async () => {} });
  assert.equal(done.import.importId, sha(bytes));
  assert.equal(seen.find(progress => progress.phase === 'retrying')?.phase, 'retrying');
});
