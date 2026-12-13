// carries: packages/host/src/github.ts apps/station/src/station.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGitHub } from '../../../../packages/host/index.ts';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter } from '../../../../packages/session/index.ts';
import { readConfig } from '../../../../packages/settings/index.ts';
import { createStation } from '../../src/station.ts';
import { later } from '../../../../test/fixtures/teardown.ts';
test('the station serves the GitHub routes to a signed-in page only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-github-station-'));
  const previousHome = process.env.HOME;
  process.env.HOME = join(root, 'home');
  later(t, async () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'home'));
  await mkdir(join(root, 'workspace'));
  const origin = 'https://station.test';
  const password = 'fixture password';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_WORKSPACE: join(root, 'workspace'),
    PF_STATION_STATE: join(root, 'state') });
  const adapter: Adapter = { available: async () => true, start: async () => { throw new Error('Unexpected agent launch'); } };
  const station = createStation(config, { pi: adapter, claude: adapter }, undefined, undefined,
    { proc: join(root, 'proc'), cgroup: join(root, 'cgroup') });
  station.server.listen(0, '127.0.0.1');
  later(t, () => station.close());
  await once(station.server, 'listening');
  const port = (station.server.address() as AddressInfo).port;
  const api = (path: string, cookie = '', data?: object) => new Promise<{ code: number; body: Record<string, unknown>; cookie: string }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: data ? 'POST' : 'GET', headers: {
      host: config.origin.host, origin, cookie, ...(data && { 'content-type': 'application/json' }),
    } }, res => {
      let raw = '';
      res.setEncoding('utf8').on('data', chunk => { raw += chunk; });
      res.on('end', () => resolve({ code: res.statusCode!, body: JSON.parse(raw), cookie: res.headers['set-cookie']?.[0]?.split(';')[0] ?? '' }));
    });
    req.on('error', reject).end(data ? JSON.stringify(data) : undefined);
  });
  assert.equal((await api('/api/settings/github')).code, 401);
  const refused = await api('/api/settings/github', '', { action: 'install' });
  assert.equal(refused.code, 401);
  assert.equal(refused.body.outcome, 'refused');
  const { cookie } = await api('/api/web-auth', '', { password });
  const read = await api('/api/settings/github', cookie);
  assert.equal(read.code, 200);
  assert.deepEqual(read.body.gh, { state: 'missing' });
  assert.equal((await api('/api/settings/github?other=1', cookie)).code, 400);
  const unknown = await api('/api/settings/github', cookie, { action: 'nope' });
  assert.equal(unknown.code, 400);
  assert.equal((await api('/api/settings/github', cookie, { action: 'cancel' })).code, 409);
});

// PF_STATION_GITHUB_TEST_REAL=1: the real latest gh from github.com into a temporary HOME — the download, the official
// checksum and the version check; no login.
test('installs the real latest gh release from GitHub', { skip: process.env.PF_STATION_GITHUB_TEST_REAL !== '1', timeout: 35 * 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-github-real-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  await Promise.all([mkdir(home), mkdir(join(root, 'state')), mkdir(join(root, 'workspace'))]);
  const github = createGitHub({ state: join(root, 'state'), workspace: join(root, 'workspace'), home, env: {} });
  later(t, () => github.close());
  await github.change({ kind: 'user' }, { body: { action: 'install' }, verify() {} }, new AbortController().signal);
  const read = () => github.read({ kind: 'user' }, { verify() {}, fresh: false }, new AbortController().signal);
  let status = await read();
  while (status.job?.state === 'running') {
    await delay(500);
    status = await read();
  }
  assert.equal(status.job?.state, 'done', JSON.stringify(status.job));
  assert.equal(status.gh.state, 'ready');
  assert.equal(status.gh.state === 'ready' && status.gh.version, status.job?.version);
  assert.ok((status.job?.download?.received ?? 0) > 5 * 1024 * 1024);
  assert.equal(status.job?.download?.received, status.job?.download?.total);
  assert.deepEqual(status.account, { state: 'signed-out' });
  assert.deepEqual(readdirSync(join(home, '.local')).filter(name => name.startsWith('.pf-gh-')), []);
});
