// carries: packages/session/src/agy-account.ts apps/station/src/station.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { createStation } from '../../src/station.ts';

const link = 'https://antigravity.google/oauth/authorize?response_type=code&client_id=fixture&redirect_uri=https%3A%2F%2Fantigravity.google%2Fcallback&state=fixture-state&code_challenge=fixture';

async function serve(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-station-agy-account-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const state = join(root, 'state');
  const log = join(root, 'calls.jsonl');
  const binary = join(root, "agy fixture ' $binary.mjs");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(workspace, { recursive: true })]);
  await copyFile(new URL('../../../../packages/session/test/fixtures/agy-account.mjs', import.meta.url), binary);
  await chmod(binary, 0o700);
  const env = { HOME: home, PF_STATION_AGY: binary, PF_AGY_ACCOUNT_FIXTURE_MODE: '', PF_AGY_ACCOUNT_FIXTURE_STATE: join(root, 'signed-in'),
    PF_AGY_ACCOUNT_FIXTURE_HOME: home, PF_AGY_ACCOUNT_FIXTURE_LOG: log, PF_AGY_ACCOUNT_FIXTURE_PID: join(root, 'login.pid'),
    PF_STATION_PASSWORD: 'fixture-secret', PI_WEB_PASSWORD: 'fixture-secret', CLAUDECODE: '1' };
  const before = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const config = readConfig({ PF_STATION_PASSWORD: 'fixture password', PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: state, PF_STATION_WORKSPACE: workspace });
  const adapter: Adapter = { available: async () => true, start: async () => { throw new Error('Unexpected launch'); } };
  const station = createStation(config, { pi: adapter, claude: adapter });
  t.after(() => station.close());
  station.server.listen(0, '127.0.0.1');
  await once(station.server, 'listening');
  const address = station.server.address();
  assert.ok(address && typeof address === 'object');
  config.origin.port = String(address.port);
  const origin = config.origin.origin;
  const api = async (method: string, path: string, body?: unknown, cookie = '') => {
    const response = await fetch(origin + path, { method, headers: { origin, ...(cookie && { cookie }),
      ...(body !== undefined && { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown>, raw: text,
      cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '' };
  };
  const calls = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const waitFor = async <T>(read: () => Promise<T>, until: (value: T) => boolean): Promise<T> => {
    for (let at = 0; at < 200; at++) {
      const value = await read();
      if (until(value)) return value;
      await delay(10);
    }
    throw new Error('Fixture did not reach the expected state');
  };
  const owner = await api('POST', '/api/web-auth', { password: 'fixture password' });
  assert.equal(owner.status, 200);
  const pairing = await api('POST', '/api/devices/pairing', {}, owner.cookie);
  const claimed = await api('POST', '/api/devices/claim', { ticket: String(pairing.body.url).split('#v1.')[1], name: 'fixture', platform: 'android' });
  assert.equal(claimed.status, 200);
  return { api, calls, waitFor, owner: owner.cookie, device: claimed.cookie, origin };
}

test('agy account routes are owner-only: device rejected, login input and logout complete, no secrets leak', { timeout: 20_000 }, async t => {
  const app = await serve(t);
  assert.equal((await app.api('GET', '/api/settings/agy-account')).status, 401);
  assert.equal((await app.api('GET', '/api/settings/agy-login')).status, 401);
  assert.equal((await app.api('POST', '/api/settings/agy-login', { action: 'start' })).status, 401);
  for (const [method, path, body] of [
    ['GET', '/api/settings/agy-account', undefined], ['GET', '/api/settings/agy-login?id=missing', undefined],
    ['POST', '/api/settings/agy-login', { action: 'start' }], ['POST', '/api/settings/agy-login', { action: 'logout' }],
    ['POST', '/api/harnesses', { harness: 'antigravity' }], ['POST', '/api/harnesses', { harness: 'antigravity', action: 'update' }],
  ] as const) {
    assert.equal((await app.api(method, path, body, app.device)).status, 403, `${method} ${path} device`);
  }
  assert.equal((await app.api('GET', '/api/harnesses', undefined, app.device)).status, 200);
  const before = await app.api('GET', '/api/settings/agy-account', undefined, app.owner);
  assert.equal(before.status, 200);
  assert.deepEqual(before.body, { available: true, loggedIn: false });
  const started = await app.api('POST', '/api/settings/agy-login', { action: 'start' }, app.owner);
  assert.equal(started.status, 200);
  const id = String(started.body.id);
  const prompted = await app.waitFor(() => app.api('GET', `/api/settings/agy-login?id=${id}`, undefined, app.owner), reply => reply.raw.includes(link));
  assert.equal(prompted.body.output, `请打开 Antigravity 官方链接，把授权码粘贴到这里。\n${link}\n`);
  assert.doesNotMatch(prompted.raw, /fixture-secret|evil\.test|access_token/);
  assert.equal((await app.api('POST', '/api/workstation/maintenance', { action: 'enter' }, app.owner)).status, 409);
  assert.equal((await app.api('POST', '/api/settings/agy-login', { action: 'input', id, input: 'fixture-code' }, app.owner)).status, 200);
  const done = await app.waitFor(() => app.api('GET', `/api/settings/agy-login?id=${id}`, undefined, app.owner), reply => reply.body.state === 'done');
  assert.deepEqual(done.body, { id, state: 'done', output: 'Antigravity 登录完成。' });
  const loginCalls = await app.calls();
  assert.ok(loginCalls.some(call => call.opcode === 'login' && call.force === '1' && call.update === '1'));
  for (const call of loginCalls) {
    assert.equal(call.force, '1'); assert.equal(call.update, '1');
    assert.equal(call.password, false); assert.equal(call.web, false); assert.equal(call.claude, false);
  }
  const out = await app.api('POST', '/api/settings/agy-login', { action: 'logout' }, app.owner);
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, { available: true, loggedIn: false });
  assert.equal((await app.api('GET', `/api/settings/agy-login?id=${id}`, undefined, app.owner)).status, 404);
});
