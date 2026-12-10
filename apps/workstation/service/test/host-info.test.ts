// carries: apps/workstation/service/host-info.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { HttpError, json } from '../http.ts';
import { createHostInfo, hostInfoRoute } from '../host-info.ts';

async function fixture(t: TestContext, { env = {}, image = 'rc' as string | null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-info-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  await mkdir(join(state, 'components'), { recursive: true });
  const channelFile = join(root, 'channel.json');
  if (image) await writeFile(channelFile, JSON.stringify({ channel: image, origins: ['https://dl.example.test'] }));
  const changes = { n: 0 };
  const info = createHostInfo({ state, channelFile, env, changed: () => { changes.n++; } });
  const origin = new URL('http://127.0.0.1');
  const server = createServer((req, res) => {
    info.handle(req, res, new URL(req.url!, origin), { token: 'fixture', verify() {}, origin }).then(handled => {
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
    const response = await fetch(`${origin.origin}${hostInfoRoute}${query}`, { method,
      ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const file = join(state, 'components', 'host-info.json');
  const saved = async () => JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  return { info, call, file, saved, changes, state, channelFile, components: join(state, 'components') };
}

test('first start: PF_STATION_DEV=1 makes a 开发版 host on the 开发版 channel, three channels to choose', async t => {
  const f = await fixture(t, { env: { PF_STATION_DEV: '1' } });
  f.info.ensure();
  assert.deepEqual(await f.saved(), { schema: 1, dev: true, channel: 'dev' });
  assert.deepEqual((await f.call()).body, { dev: true, channel: 'dev', choices: ['release', 'rc', 'dev'] });
});

test('first start without the parameter (or any other value) makes a non-dev host: two channels, the image\'s where allowed', async t => {
  for (const [env, image, channel] of [[{}, 'rc', 'rc'], [{ PF_STATION_DEV: 'yes' }, 'dev', 'rc'], [{ PF_STATION_DEV: '0' }, 'release', 'release']] as const) {
    const f = await fixture(t, { env, image });
    f.info.ensure();
    assert.deepEqual(await f.saved(), { schema: 1, dev: false, channel }, JSON.stringify(env));
    assert.deepEqual((await f.call()).body, { dev: false, channel, choices: ['release', 'rc'] });
  }
});

test('the parameter is read once: a written file holds over a changed container parameter', async t => {
  const f = await fixture(t);
  await writeFile(f.file, `${JSON.stringify({ schema: 1, dev: true, channel: 'rc' })}\n`);
  f.info.ensure();
  assert.deepEqual(await f.saved(), { schema: 1, dev: true, channel: 'rc' });
  const again = createHostInfo({ state: f.state, channelFile: f.channelFile, env: { PF_STATION_DEV: '1' } });
  again.ensure();
  assert.deepEqual(await f.saved(), { schema: 1, dev: true, channel: 'rc' });
  // An unreadable record is no choice: the next start writes the defaults again.
  for (const bad of ['{"schema":1,"dev":false,"channel":"dev"}', '{"schema":2,"dev":true,"channel":"rc"}', 'dev\n',
    '{"schema":1,"dev":"yes","channel":"rc"}', '{"schema":1,"dev":true,"channel":"rc","x":1}']) {
    await writeFile(f.file, bad);
    assert.deepEqual((await f.call()).body, { dev: false, channel: 'rc', choices: ['release', 'rc'] }, bad);
    f.info.ensure();
    assert.deepEqual(await f.saved(), { schema: 1, dev: false, channel: 'rc' }, bad);
  }
});

test('settings change the file whole, atomically, and ask for a check; turning 开发版 off moves its host off the 开发版 channel', async t => {
  const f = await fixture(t);
  f.info.ensure();
  assert.equal((await f.call('POST', { channel: 'dev' })).status, 409);
  assert.deepEqual((await f.call('POST', { dev: true })).body, { dev: true, channel: 'rc', choices: ['release', 'rc', 'dev'] });
  assert.deepEqual((await f.call('POST', { channel: 'dev' })).body, { dev: true, channel: 'dev', choices: ['release', 'rc', 'dev'] });
  assert.deepEqual(await f.saved(), { schema: 1, dev: true, channel: 'dev' });
  assert.deepEqual((await f.call('POST', { dev: false })).body, { dev: false, channel: 'rc', choices: ['release', 'rc'] });
  assert.deepEqual((await f.call('POST', { dev: false, channel: 'release' })).body.channel, 'release');
  assert.deepEqual(await f.saved(), { schema: 1, dev: false, channel: 'release' });
  assert.equal(f.changes.n, 4);
  // No temporary file is left beside it.
  assert.deepEqual(await readdir(f.components), ['host-info.json']);
});

test('only dev and a known channel are accepted; nothing else is written', async t => {
  const f = await fixture(t);
  for (const body of [{ channel: 'stable' }, { channel: 'DEV' }, {}, { dev: 'true' }, { channel: 'rc', extra: 1 }, { dev: 1 }]) {
    assert.equal((await f.call('POST', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await f.call('GET', undefined, '?x=1')).status, 400);
  assert.equal((await f.call('PUT', { channel: 'rc' })).status, 405);
  await assert.rejects(readFile(f.file), { code: 'ENOENT' });
  assert.equal(f.changes.n, 0);
});

test('a station the Bundle does not run has nothing to choose and writes no file', async t => {
  const f = await fixture(t, { image: null, env: { PF_STATION_DEV: '1' } });
  f.info.ensure();
  await assert.rejects(readFile(f.file), { code: 'ENOENT' });
  assert.deepEqual((await f.call()).body, { dev: null, channel: null, choices: [] });
  assert.equal((await f.call('POST', { channel: 'rc' })).status, 409);
});

test('an image on another channel than the three (a rehearsal\'s test channel) gets no file and offers no choice', async t => {
  const f = await fixture(t, { image: 'test', env: { PF_STATION_DEV: '1' } });
  f.info.ensure();
  await assert.rejects(readFile(f.file), { code: 'ENOENT' });
  assert.deepEqual((await f.call()).body, { dev: null, channel: null, choices: [] });
});
