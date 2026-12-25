import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { topics } from '@polyforge/events';
import { readConfig } from '@polyforge/settings/service';
import { recordingHub } from '../../../test/ts/hub.mts';
import { parseEngineArgs } from '../src/engine/index.ts';
import { production } from '../src/production.ts';

const origin = 'https://host.test', password = 'fixture';

test('a ticket closed from a page is told on its project\'s topic', { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-close-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ticket = { id: 'wi_local1', project: 'demo', slug: 'demo#1', status: 'ready', waiting_on: 'owner', goal: 'x' };
  const hub = await recordingHub(t, ({ uri }) => ({ status: 200,
    body: JSON.stringify(uri.includes('/work-items/') ? ticket : { items: [], machines: [] }) }));
  const lanes = join(root, 'lanes'), config = join(root, 'config.toml');
  await mkdir(lanes);
  await writeFile(config, `[hub.default]
server = "${hub.url}"
api_key = "fixture"
[workspace."${root}"]
name = "ws"
project.demo.hub = "default"
`, { mode: 0o600 });
  const station = production(
    readConfig({ PF_STATION_STATE: join(root, 'state'), PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_WORKSPACE: root }),
    parseEngineArgs(['--config', config, '--workflows-dir', lanes, '--data-dir', join(root, 'data'), '--socket', join(root, 's'),
      '--machine-id', 'fixture', '--heartbeat-every', '0']),
    { env: { HOME: root, PATH: process.env.PATH }, home: root, cwd: root, log() {} });
  t.after(() => station.close());
  await station.start();
  if (!station.server.listening) await once(station.server.listen(0, '127.0.0.1'), 'listening');
  const { port } = station.server.address() as AddressInfo;
  const post = (path: string, body: unknown, cookie = '') => new Promise<{ status?: number; headers: IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'POST',
      headers: { host: new URL(origin).host, origin, 'content-type': 'application/json', cookie } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject).end(JSON.stringify(body));
  });
  const login = await post('/api/web-auth', { password });
  assert.equal(login.status, 200, login.text);
  const cookie = login.headers['set-cookie']!.map(line => line.split(';')[0]).join('; ');
  const { bus } = station.services, topic = topics.wi('default', 'demo');
  const told: unknown[] = [];
  t.after(bus.subscribe([topic], { epoch: bus.epoch, seq: 0 }, event => {
    if ('kind' in event && event.kind !== 'queue.changed') told.push([event.kind, event.data]);
  }));
  const reply = await post('/api/polyforge/prep', { wi: ticket.id, profile: 'default', workspace: root, action: 'close' }, cookie);
  assert.deepEqual([reply.status, JSON.parse(reply.text)], [200, { ok: true, action: 'close' }]);
  assert.deepEqual(told, [['wi.closed', { hub: 'default', project: 'demo', wi: ticket.id }]]);
});
