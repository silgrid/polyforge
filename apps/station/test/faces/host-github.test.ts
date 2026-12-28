// carries: packages/host/src/github.ts apps/station/src/station.ts
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGitHub } from '@polyforge/host/station';
import { setTimeout as delay } from 'node:timers/promises';
import { readConfig } from '@polyforge/settings/service';
import { pageApi } from './http-station.ts';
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
  const api = await pageApi(t, config, root);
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
