// carries: apps/station/src/faces/host.ts apps/station/src/station.ts packages/host/src/host-update.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Adapter } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { createStation } from '../../src/station.ts';
import { later } from '../../../../test/fixtures/teardown.ts';

/** A native host's station whose last operation was an update to 0.3.0-rc.6, and a signed-in page's requests to it. */
async function native(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-host-update-station-'));
  const release = join(root, 'install/releases/0.3.0-rc.6'), state = join(root, 'state'), host = join(state, 'host');
  const previousHome = process.env.HOME;
  process.env.HOME = join(root, 'home');
  later(t, async () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  for (const path of [join(root, 'home'), join(release, 'web'), join(host, 'ops')]) await mkdir(path, { recursive: true });
  await writeFile(join(host, 'host-key'), 'fixture-only-host-key\n', { mode: 0o600 });
  await writeFile(join(release, '.release.json'), JSON.stringify({ version: '0.3.0-rc.6', minClient: '0.3.0-rc.5' }));
  await writeFile(join(host, 'host-op.last.json'), JSON.stringify({ v: 1, id: 'op_1', kind: 'upgrade', to: '0.3.0-rc.6' }));
  await writeFile(join(host, 'ops/op_1.jsonl'), '{"step":"commit","ev":"committed"}\n');
  const config = readConfig({ PF_STATION_STATE: state }, release);
  const adapter: Adapter = { available: async () => true, start: async () => { throw new Error('Unexpected agent launch'); } };
  const station = createStation({ config, adapters: { pi: adapter, claude: adapter }, resourceRoots: { proc: join(root, 'proc'), cgroup: join(root, 'cgroup') } });
  station.server.listen(0, '127.0.0.1');
  later(t, () => station.close());
  await once(station.server, 'listening');
  const { port } = station.server.address() as AddressInfo;
  let cookie = '';
  const api = (method: string, path: string, body?: object) => new Promise<{ code: number; body: any }>((resolve, reject) => {
    request({ hostname: '127.0.0.1', port, path, method, headers: { host: config.origin.host, origin: config.origin.origin, cookie,
      ...(body && { 'content-type': 'application/json' }) } }, res => {
      let raw = '';
      cookie = res.headers['set-cookie']?.[0]?.split(';')[0] ?? cookie;
      res.setEncoding('utf8').on('data', chunk => { raw += chunk; }).on('end', () => resolve({ code: res.statusCode!, body: JSON.parse(raw) }));
    }).on('error', reject).end(body && JSON.stringify(body));
  });
  assert.equal((await api('GET', '/api/host/update')).code, 401);
  await api('POST', '/api/web-auth', { password: 'fixture-only-host-key' });
  return api;
}

for (const [name, platform, target] of [
  ['a remote Linux host answers its page with its update', 'linux', process.arch === 'arm64' ? 'linux-arm64' : 'linux-amd64'],
  ['a Mac host answers its page with its update', 'darwin', 'darwin-arm64'],
] as const) test(name, async t => {
  if (process.platform !== platform) t.mock.property(process, 'platform', platform);
  const asked = t.mock.method(globalThis, 'fetch', async (_url: string) => new Response(null, { status: 404 }));
  const api = await native(t);
  assert.deepEqual(await api('GET', '/api/host/update'),
    { code: 200, body: { status: 'committed', op: { id: 'op_1', kind: 'upgrade', to: '0.3.0-rc.6' }, events: [{ step: 'commit', ev: 'committed' }] } });
  assert.deepEqual(await api('GET', '/api/host/update/candidate'), { code: 200, body: null });
  const { code, body } = await api('POST', '/api/host/update');
  assert.deepEqual([code, body.error], [409, '没有可更新的版本，请刷新页面。']);
  const read = asked.mock.calls.map(({ arguments: [url] }) => String(url));
  assert.ok(read.length > 0 && read.every(url => url.endsWith(`/bundle/${target}/manifest.json`)), String(read));
});
