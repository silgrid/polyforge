// carries: packages/session/src/harness/quota/*.ts packages/session/src/harness/account/*.ts apps/station/src/station.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { HarnessQuota } from '@polyforge/contract';
import type { Adapter } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { createStation } from '../../src/station.ts';

const T = { timeout: 60_000 };
const agy = '/api/settings/accounts/antigravity/quota';
const claude = '/api/settings/accounts/claude/quota';
const secret = 'fixture-secret';

/** Both harnesses signed in: each command logs its arguments, and prints more than its figures. */
const command = (log: string, hold: string) => `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(process.argv[2] === '--settings' ? 4 : 2).join(' ');
appendFileSync(${JSON.stringify(log)}, args + '\\n');
if (args === 'usage --json') writeFileSync(${JSON.stringify(hold)} + '.pid', String(process.pid));
process.stderr.write('${secret}\\n');
if (args === 'auth status') process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: '${secret}' }));
else if (args === 'usage --json') {
  while (existsSync(${JSON.stringify(hold)})) await new Promise(resolve => setTimeout(resolve, 10));
  process.stdout.write(JSON.stringify({ response: '${secret}', command: { data: { description: '${secret}', groups: [
    { name: 'Gemini Models', description: '${secret}', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.25, description: '${secret}' }] }] } } }));
} else if (args.startsWith('-p /usage')) process.stdout.write(JSON.stringify({ type: 'assistant', session_id: '${secret}',
  message: { content: [{ type: 'text', text: '${secret}' }] },
  usage_report: { session: { total_cost_usd: 0 }, rate_limits: { limits: [{ kind: 'session', percent: 42, resets_at: null }] } } }) + '\\n');
else if (args !== 'login --status' && args !== 'logout') process.exitCode = 64;
`;

async function serve(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-station-quota-'));
  const [home, workspace, state, log, hold, binary] = ['home', 'workspace', 'state', 'calls', 'hold', 'harness.mjs'].map(name => join(root, name)) as
    [string, string, string, string, string, string];
  await Promise.all([mkdir(home), mkdir(workspace)]);
  await writeFile(binary, command(log, hold), { mode: 0o700 });
  const env: Record<string, string> = { HOME: home, PF_STATION_AGY: binary, PF_STATION_CLAUDE: binary };
  const before = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of before) if (value === undefined) delete process.env[key]; else process.env[key] = value;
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
    const raw = await response.text();
    return { status: response.status, raw, body: JSON.parse(raw), cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '' };
  };
  const owner = (await api('POST', '/api/web-auth', { password: 'fixture password' })).cookie;
  const pairing = await api('POST', '/api/devices/pairing', {}, owner);
  const device = (await api('POST', '/api/devices/claim', { ticket: String(pairing.body.url).split('#v1.')[1], name: 'fixture', platform: 'android' })).cookie;
  assert.ok(owner && device);
  return { api, owner, device, hold, origin, close: () => station.close(), file: join(state, 'harness-quota.json'),
    calls: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean) };
}
const shown = (quota: HarnessQuota) => quota.accounts.default;

test('a paired phone neither reads nor queries the quota of an account only the owner may touch, and no command runs for it', T, async t => {
  const { api, device, origin, calls } = await serve(t);
  for (const cookie of ['', device]) {
    const status = cookie ? 403 : 401;
    assert.equal((await api('GET', agy, undefined, cookie)).status, status);
    assert.equal((await api('POST', agy, { action: 'refresh' }, cookie)).status, status);
    assert.equal((await api('POST', agy, { interval: 0 }, cookie)).status, status);
  }
  // Refused before the body is read.
  assert.equal((await fetch(origin + agy, { method: 'POST', body: 'x', headers: { origin, cookie: device, 'content-type': 'text/plain' } })).status, 403);
  assert.deepEqual(await calls(), []);
  assert.equal((await api('GET', claude, undefined, device)).status, 200);
  assert.equal(shown((await api('POST', claude, { action: 'refresh' }, device)).body)?.status, 'ok');
});

test('reading the quota runs nothing; a refresh and an interval answer with it, and nothing else a command printed goes anywhere', T, async t => {
  const { api, owner, calls, file } = await serve(t);
  const printed: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    t.mock.method(stream, 'write', (chunk: string | Uint8Array) => { printed.push(String(chunk)); return true; });
  }
  const first = await api('GET', agy, undefined, owner);
  const { nextAt, ...rest } = first.body as HarnessQuota;
  assert.deepEqual(rest, { supported: true, interval: 60, accounts: {} });
  assert.ok(Date.parse(nextAt!) > Date.now());
  assert.deepEqual((await api('GET', claude, undefined, owner)).body,
    { supported: true, interval: 0, note: '官方没有说明能不能定时查，默认关闭', accounts: {} });
  assert.deepEqual(await calls(), []);
  const answers = [await api('POST', agy, { action: 'refresh' }, owner), await api('POST', claude, { action: 'refresh' }, owner),
    await api('POST', claude, { interval: 30 }, owner), await api('GET', agy, undefined, owner)];
  assert.deepEqual(answers.map(({ status }) => status), [200, 200, 200, 200]);
  assert.deepEqual(shown(answers[0]!.body)?.meters, [{ type: 'limit', id: 'gemini-5h', label: 'Gemini Models 5 小时', usedPercent: 75 }]);
  assert.deepEqual(shown(answers[1]!.body)?.meters, [{ type: 'limit', id: 'session', label: '5 小时', usedPercent: 42 }]);
  assert.equal(answers[2]!.body.interval, 30);
  assert.deepEqual(answers[3]!.body, answers[0]!.body);
  const ran = await calls();
  assert.deepEqual(ran.map(args => args.slice(0, 9)), ['login --s', 'usage --j', 'auth stat', 'auth stat', '-p /usage']);
  const kept = await readFile(file, 'utf8');
  assert.match(kept, /gemini-5h/);
  t.mock.restoreAll();
  for (const text of [...answers.map(({ raw }) => raw), kept, ...printed]) assert.ok(!text.includes(secret), text);
});

test('a harness without an account has no quota, and a request that is neither is refused', T, async t => {
  const { api, owner, calls } = await serve(t);
  for (const harness of ['pi', 'codex', 'toString']) {
    assert.equal((await api('GET', `/api/settings/accounts/${harness}/quota`, undefined, owner)).status, 404);
    assert.equal((await api('POST', `/api/settings/accounts/${harness}/quota`, { action: 'refresh' }, owner)).status, 404);
  }
  for (const body of [{}, { interval: 15 }, { action: 'start' }]) assert.equal((await api('POST', agy, body, owner)).status, 400);
  assert.deepEqual(await calls(), []);
});

test('a query holds off no maintenance, which refuses only a new interval; a sign-out drops the figures', T, async t => {
  const { api, owner, calls, hold } = await serve(t);
  await writeFile(hold, '');
  const refresh = api('POST', agy, { action: 'refresh' }, owner);
  for (const deadline = Date.now() + 20_000; !(await calls()).includes('usage --json') && Date.now() < deadline;) await delay(10);
  assert.equal((await api('POST', '/api/workstation/maintenance', { action: 'enter' }, owner)).status, 200);
  assert.equal((await api('POST', agy, { interval: 0 }, owner)).status, 409);
  await rm(hold);
  assert.equal(shown((await refresh).body)?.status, 'ok');
  assert.equal((await api('POST', '/api/workstation/maintenance', { action: 'leave' }, owner)).status, 200);
  assert.equal((await api('POST', '/api/settings/accounts/antigravity/sign-in', { action: 'sign-out' }, owner)).status, 200);
  assert.deepEqual((await api('GET', agy, undefined, owner)).body.accounts, {});
});

test('the station closes only after the query under way has ended', T, async t => {
  const { api, owner, hold, close } = await serve(t);
  await writeFile(hold, '');
  t.after(() => rm(hold, { force: true }));
  const refresh = api('POST', agy, { action: 'refresh' }, owner).catch(() => undefined);
  let pid = 0;
  for (const deadline = Date.now() + 20_000; !pid && Date.now() < deadline; await delay(10)) pid = Number(await readFile(`${hold}.pid`, 'utf8').catch(() => ''));
  assert.ok(pid, 'the query runs');
  process.kill(pid, 0);
  await close();
  await refresh;
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
