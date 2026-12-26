// carries: packages/host/src/host-health.ts, packages/host/src/native-health.ts, apps/station/src/station.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { createStation } from '../../src/station.ts';
const unix = { skip: process.platform === 'win32' && 'needs sh', timeout: 30_000 };
type Data = Record<string, unknown>;
const report = {
  checks: [
    { name: 'config', status: 'pass', detail: 'loaded from /x/config.toml', cell: 'default' },
    { name: 'pf build', status: 'pass', detail: '0.3.0-dev.31' },
    { name: 'host prerequisites', status: 'fail', detail: 'unmet: gcc — install it', cell: 'default' },
    { name: 'git identity', status: 'warn', detail: 'no user.name' },
  ],
  cells: { default: { harnesses: { pi: { bin: 'pi', found: true, version: '0.70.0' }, claude: { bin: 'claude', found: false } } } },
};

/** A fake pf in `dir`: `mode` picks what it does; it keeps its argv and environment names in `dir/seen`. */
function fakePf(dir: string) {
  const pf = join(dir, 'pf');
  writeFileSync(join(dir, 'report'), [...report.checks, { cells: report.cells }].map(line => `${JSON.stringify(line)}\n`).join(''));
  writeFileSync(join(dir, 'mode'), 'report');
  writeFileSync(pf, `#!/bin/sh
D='${dir}'
printf '%s\\n' "$*" > "$D/seen"
env | cut -d= -f1 | sort >> "$D/seen"
case "$(cat "$D/mode")" in
  report) cat "$D/report"; exit 1;;
  garbage) echo 'doctor: something broke' >&2; echo 'not json'; exit 1;;
  usage) echo 'usage: pf doctor' >&2; exit 2;;
  stall) sleep 30; exit 0;;
esac
`);
  chmodSync(pf, 0o755);
  return { pf, mode: (mode: string) => writeFileSync(join(dir, 'mode'), mode), seen: () => readFileSync(join(dir, 'seen'), 'utf8') };
}

test('the station serves /api/host/health to a signed-in page only (station.ts)', { ...unix, timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-health-station-'));
  const own = { HOME: join(root, 'home'), POLYFORGE_CONFIG_DIR: join(root, 'config') };
  const previous = Object.keys(own).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, own);
  t.after(async () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'home'));
  await mkdir(join(root, 'config'));
  await mkdir(join(root, 'workspace'));
  writeFileSync(join(root, 'config/config.toml'), `[workspace."${join(root, 'workspace')}"]\nname = "workspace"\n`);
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  const fake = fakePf(root);
  const origin = 'https://station.test';
  const password = 'fixture password';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_WORKSPACE: join(root, 'workspace'),
    PF_STATION_STATE: join(root, 'state'), PF_STATION_PF: fake.pf });
  const adapter: Adapter = { available: async () => true, start: async () => { throw new Error('Unexpected agent launch'); } };
  async function startStation(cfg: typeof config) {
    const station = createStation(cfg, { pi: adapter, claude: adapter }, undefined, undefined,
      { proc: join(root, 'proc'), cgroup: join(root, 'cgroup') });
    const listening = once(station.server, 'listening');
    station.server.listen(0, '127.0.0.1');
    t.after(() => station.close());
    await listening;
    const port = (station.server.address() as AddressInfo).port;
    return (path: string, cookie = '', data?: object) => new Promise<{ code: number; body: Data; cookie: string }>((done, reject) => {
      const req = httpRequest({ hostname: '127.0.0.1', port, path, method: data ? 'POST' : 'GET', headers: {
        host: cfg.origin.host, origin, cookie, ...(data && { 'content-type': 'application/json' }),
      } }, res => {
        let raw = '';
        res.setEncoding('utf8').on('data', chunk => { raw += chunk; });
        res.on('end', () => done({ code: res.statusCode!, body: JSON.parse(raw), cookie: res.headers['set-cookie']?.[0]?.split(';')[0] ?? '' }));
      });
      req.on('error', reject).end(data ? JSON.stringify(data) : undefined);
    });
  }
  const api = await startStation(config);
  assert.equal((await api('/api/host/health')).code, 401);
  assert.equal((await api('/api/host/health', '', { action: 'run' })).code, 401);
  const { cookie } = await api('/api/web-auth', '', { password });
  assert.deepEqual((await api('/api/host/health', cookie)).body, {});
  const started = await api('/api/host/health', cookie, { action: 'run' });
  assert.equal(started.code, 200);
  const deadline = Date.now() + 30_000;
  let run = (started.body.run ?? {}) as Data;
  while (run.state === 'running' && Date.now() < deadline) {
    await delay(50);
    run = (await api('/api/host/health', cookie)).body.run as Data;
  }
  assert.equal(run.state, 'done', JSON.stringify(run));
  assert.deepEqual((run.doctor as Data).checks, report.checks);
  assert.deepEqual((run.disks as Data[]).map(disk => disk.holds), [['state', 'install', 'workspace']]);
  assert.match(fake.seen(), /^doctor --page\n/);
  assert.equal((await api('/api/host/health', cookie, { action: 'nope' })).code, 400);
  assert.equal((await api('/api/host/health', cookie, { action: 'prune', target: 'scratch' })).code, 400);

  if (process.platform === 'linux') {
    const state = join(root, 'native-state');
    const installRoot = join(root, 'native-install');
    await mkdir(state);
    await mkdir(installRoot);
    const native = await startStation({ ...config, state, native: { local: new URL('http://127.0.0.1:30141'),
      localPreview: new URL('http://127.0.0.1:30142'), installRoot, release: { version: '0.3.0', minClient: '0.3.0' } } });
    assert.equal((await native('/api/host/health')).code, 401);
    assert.equal((await native('/api/host/health', '', { action: 'run' })).code, 401);
    const login = await native('/api/web-auth', '', { password });
    assert.ok(login.cookie);
    assert.deepEqual((await native('/api/host/health', login.cookie)).body, {});
    assert.equal((await native('/api/host/health', login.cookie, { action: 'run', port: 1 })).code, 400);
    assert.equal((await native('/api/host/health?unit=another.service', login.cookie)).code, 400);
    assert.deepEqual((await native('/api/host/health', login.cookie)).body, {});
  }
});
