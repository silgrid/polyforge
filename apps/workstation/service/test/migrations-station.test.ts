// carries: apps/workstation/service/station.ts apps/workstation/service/migrations.ts
// 数据迁移 through the station: /api/migrations needs the host login and the host's own origin, its writes are
// admitted like every write, and the station's close stops the transfers but keeps their state.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { createStation } from '../station.ts';

type Body = Record<string, any>;

test('through the station: login and same origin required; the list, a job and its delete; close keeps the jobs', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-migx-station-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  const state = join(root, 'state');
  const ws = join(workspace, 'alpha');
  await mkdir(ws, { recursive: true });
  await mkdir(state);
  await writeFile(join(state, 'workspaces.json'), JSON.stringify({ version: 1,
    workspaces: [{ path: ws, name: 'alpha', addedAt: '2026-12-04T00:00:00.000Z' }] }), { mode: 0o600 });
  const origin = 'http://127.0.0.1:30198';
  const config = readConfig({ PF_STATION_PASSWORD: 'fixture only', PF_STATION_ORIGIN: origin, PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  const adapter: Adapter = { available: async () => false, async start() { throw new Error('no runtime in this test'); } };
  const station = createStation(config, { pi: adapter, claude: adapter });
  station.server.listen(0, '127.0.0.1');
  let closed = false;
  t.after(() => closed ? undefined : station.close());
  await once(station.server, 'listening');
  const base = `http://127.0.0.1:${(station.server.address() as AddressInfo).port}`;
  const raw = (method: string, path: string, headers: Record<string, string>, body?: string) =>
    new Promise<{ status: number; body: Body; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
      const req = request(base + path, { method, headers: { host: '127.0.0.1:30198', origin, ...headers } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
      });
      req.on('error', reject);
      req.end(body);
    });
  const json = { 'content-type': 'application/json' };
  // A mac-local job needs no ssh: it is the one a test can make without a source machine.
  const create = JSON.stringify({ workspace: ws, source: { kind: 'mac-local', engine: '/var/run/docker.sock', container: 'workstation-1',
    path: '/root/exports/pf-v02-export-20261204T010203Z-1a2b3c4d.tar.gz', size: 10, sha256: 'a'.repeat(64) } });
  assert.equal((await raw('GET', '/api/migrations', {})).status, 401);
  assert.equal((await raw('GET', '/api/migrations/kit', {})).status, 401);
  assert.equal((await raw('POST', '/api/migrations', json, create)).status, 401);
  const login = await raw('POST', '/api/web-auth', json, JSON.stringify({ password: 'fixture only' }));
  const cookie = String(login.headers['set-cookie']).split(';', 1)[0];
  assert.equal((await raw('POST', '/api/migrations', { ...json, cookie, origin: 'http://evil.test' }, create)).status, 403);
  const listed = await raw('GET', '/api/migrations', { cookie });
  assert.deepEqual([listed.status, listed.body], [200, { jobs: [], kit: null, workspaces: [{ path: ws, name: 'alpha' }], imported: [] }]);
  // Run from source, the station has no export kit.
  assert.equal((await raw('GET', '/api/migrations/kit', { cookie })).body.code, 'kit-missing');
  const made = await raw('POST', '/api/migrations', { ...json, cookie }, create);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const { id } = made.body.job;
  assert.equal(made.body.job.status, 'transferring');
  assert.equal((await raw('DELETE', `/api/migrations/${id}`, { cookie })).body.code, 'state');
  await station.close();
  closed = true;
  assert.equal(existsSync(join(state, 'migrations', id, 'job.json')), true);
  assert.equal(existsSync(join(state, 'migrations', id, 'lock')), false);
});
