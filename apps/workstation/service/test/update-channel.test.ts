// carries: apps/workstation/service/update-channel.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { HttpError, json } from '../http.ts';
import { createUpdateChannel, updateChannelRoute } from '../update-channel.ts';

async function fixture(t: TestContext, image: Record<string, unknown> | null = { channel: 'rc', origins: ['https://dl.example.test'] }) {
  const login = { eligible: true, asked: 0 };
  const root = await mkdtemp(join(tmpdir(), 'pf-update-channel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  await mkdir(join(state, 'components'), { recursive: true });
  const channelFile = join(root, 'bootstrap', 'channel.json');
  await mkdir(join(root, 'bootstrap'));
  if (image) await writeFile(channelFile, JSON.stringify(image));
  const channel = createUpdateChannel({ state, channelFile, devEligible: async () => { login.asked++; return login.eligible; } });
  const origin = new URL('http://127.0.0.1');
  const server = createServer((req, res) => {
    channel.handle(req, res, new URL(req.url!, origin), { token: 'fixture', verify() {}, origin }).then(handled => {
      if (!handled) json(res, 404, { error: 'Not found.' });
    }, (error: unknown) => {
      if (error instanceof HttpError) json(res, error.status, { error: error.message });
      else json(res, 500, { error: String(error) });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  origin.port = String((server.address() as AddressInfo).port);
  const call = async (method = 'GET', body?: unknown, query = '') => {
    const response = await fetch(`${origin.origin}${updateChannelRoute}${query}`, { method,
      ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { root, state, channel, channelFile, call, login, file: join(state, 'components', 'update-channel') };
}

test('absent, the image\'s channel holds; a choice is written as one line and only read back, never installed', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.call()).body, { channel: 'rc', image: 'rc', choices: ['release', 'rc', 'dev'] });
  assert.equal(await f.channel.selected(), undefined);
  for (const channel of ['dev', 'release', 'rc']) {
    const written = await f.call('POST', { channel });
    assert.equal(written.status, 200);
    assert.deepEqual(written.body, { channel, image: 'rc', choices: ['release', 'rc', 'dev'] });
    assert.equal(await readFile(f.file, 'utf8'), `${channel}\n`);
    assert.equal(await f.channel.selected(), channel === 'rc' ? undefined : channel);
  }
  // A file the launcher would not accept either leaves the image's channel.
  await writeFile(f.file, 'stable\n');
  assert.equal((await f.call()).body.channel, 'rc');
  assert.equal(await f.channel.selected(), undefined);
});

test('开发版 is offered only to a host with a verified official AIHub login; losing it falls back to the image\'s channel', async t => {
  const f = await fixture(t);
  f.login.eligible = false;
  assert.deepEqual((await f.call()).body, { channel: 'rc', image: 'rc', choices: ['release', 'rc'] });
  assert.equal((await f.call('POST', { channel: 'dev' })).status, 409);
  await assert.rejects(readFile(f.file), { code: 'ENOENT' });
  assert.equal((await f.call('POST', { channel: 'release' })).body.channel, 'release');
  f.login.eligible = true;
  assert.equal((await f.call('POST', { channel: 'dev' })).body.channel, 'dev');
  f.login.eligible = false;
  // The file keeps the choice; while the login is missing the image's channel holds, and 开发版 comes back with it.
  assert.deepEqual((await f.call()).body, { channel: 'rc', image: 'rc', choices: ['release', 'rc'] });
  assert.equal(await f.channel.selected(), undefined);
  assert.equal(await readFile(f.file, 'utf8'), 'dev\n');
  f.login.eligible = true;
  assert.equal(await f.channel.selected(), 'dev');
});

test('only release, rc or dev; nothing else is accepted or written', async t => {
  const f = await fixture(t);
  for (const body of [{ channel: 'stable' }, { channel: 'test' }, { channel: 'DEV' }, {}, { channel: 'dev', extra: 1 }]) {
    assert.equal((await f.call('POST', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await f.call('GET', undefined, '?x=1')).status, 400);
  assert.equal((await f.call('PUT', { channel: 'dev' })).status, 405);
  await assert.rejects(readFile(f.file), { code: 'ENOENT' });
});

test('an image pinned to its channel offers only that one; no image offers none', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'bootstrap', 'dev-channel-pin.mjs'), '');
  await writeFile(f.file, 'dev\n');
  assert.deepEqual((await f.call()).body, { channel: 'rc', image: 'rc', choices: ['rc'] });
  assert.equal(await f.channel.selected(), undefined);
  assert.equal((await f.call('POST', { channel: 'release' })).status, 409);
  assert.equal(await readFile(f.file, 'utf8'), 'dev\n');

  const none = await fixture(t, null);
  assert.deepEqual((await none.call()).body, { channel: null, image: null, choices: [] });
  assert.equal((await none.call('POST', { channel: 'dev' })).status, 409);
});
