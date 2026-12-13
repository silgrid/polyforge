import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBus } from '@polyforge/events';
import { createMailbox, butlerAddress } from '@polyforge/messaging';
import { formatLane } from '@polyforge/workflow';
import { client, laneClient, ownerInbox, type CallRequest, type LaneFiles } from '@polyforge/contract';
import { readConfig } from '../../../packages/settings/index.ts';
import { createStation } from '../src/station.ts';
import { scenario } from '../src/faces/scenario.ts';

test('signed-in pages answer only the owner inbox and manage the selected workspace through the lane client', async t => {
  const root = await mkdtemp(join(tmpdir(), 'scenario-pages-'));
  const scope = { hub: 'local', project: 'sample' };
  const bus = createBus();
  const service = createMailbox({ state: root, bus, projectOf: () => scope, deliver: async () => assert.fail('unexpected delivery') });
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const installs: string[] = [];
  let archive: LaneFiles | undefined;
  const hub = { async doRaw(method: string, path: string, body?: unknown) {
    if (path === '/api/v1/workflows' && method === 'GET') return Buffer.from('[]');
    if (path === '/api/v1/workflows/copy/versions' && method === 'POST') {
      archive = (body as { files: LaneFiles }).files;
      return Buffer.from(JSON.stringify({ name: 'copy', version: 1 }));
    }
    if (path === '/api/v1/workflows/copy/versions/1' && method === 'GET') return Buffer.from(JSON.stringify(archive));
    assert.equal(method, 'PUT');
    installs.push(path);
    return Buffer.from('{}');
  } };
  const face = scenario({ bus, mailbox: { service, scope }, workflow: {
    workspace, factory: join(root, 'factory'), version: 1, project: scope.project, hub,
  } });
  const adapter = { available: async () => false, start: async () => { throw new Error('unexpected session'); } };
  const config = readConfig({ PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: join(root, 'state'), PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'missing') });
  const station = createStation(config, { pi: adapter, claude: adapter }, undefined, bus, { cgroup: root, proc: root }, face);
  t.after(async () => { await station.close(); await rm(root, { recursive: true, force: true }); });
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  const address = station.server.address();
  assert.ok(address && typeof address === 'object');
  config.origin.port = String(address.port);
  const origin = config.origin.origin;
  const post = (path: string, data: unknown, cookie = '', source = origin, key = '') => fetch(origin + path, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: source, cookie, ...(key && { 'idempotency-key': key }) },
    body: JSON.stringify(data),
  });
  const manager = service.for({ kind: 'butler' }, scope);
  const me = butlerAddress(scope);
  const { id } = await manager.send(me, 'owner', { text: 'continue?' });
  const answer = { id, reply: 'continue' };
  assert.equal((await post('/api/inbox/ack', answer)).status, 401);
  const login = await post('/api/web-auth', { password: 'fixture' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await post('/api/inbox/ack', answer, cookie, 'https://other.invalid')).status, 403);
  assert.equal((await post('/api/inbox/ack', { id: '' }, cookie)).status, 400);
  assert.deepEqual(await manager.inbox(me), []);
  const transport = async ({ path, method, body, signal }: CallRequest) => {
    const result = await fetch(origin + path, { method, headers: { cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
    assert.equal(result.status, 200, path);
    return result.json() as Promise<unknown>;
  };
  const call = client(transport);
  const pending = await call(ownerInbox.list, { query: 'for=owner&unread=true' });
  assert.ok(Array.isArray(pending));
  assert.equal(pending[0].id, id);
  assert.deepEqual(await call(ownerInbox.ack, { body: answer }), { ok: true });
  const key = 'answer-once';
  assert.equal((await post('/api/inbox/ack', answer, cookie, origin, key)).status, 200);
  assert.equal((await post('/api/inbox/ack', answer, cookie, origin, key)).headers.get('idempotent-replayed'), 'true');
  assert.deepEqual((await manager.inbox(me)).map(m => m.text), ['continue']);
  assert.deepEqual(await call(ownerInbox.list, { query: 'for=owner&unread=true' }), []);
  const ticket = await (await post('/api/devices/pairing', {}, cookie)).json() as { url: string };
  const claimed = await post('/api/devices/claim', { ticket: ticket.url.split('#v1.')[1], name: 'fixture', platform: 'android' });
  assert.equal(claimed.status, 200);
  const phone = claimed.headers.get('set-cookie')!.split(';')[0];
  const second = await manager.send(me, 'owner', { text: 'again?' });
  assert.equal((await post('/api/inbox/ack', { id: second.id, reply: 'yes' }, phone)).status, 200);
  assert.deepEqual((await manager.inbox(me)).map(m => m.text), ['continue', 'yes']);
  const selection = { workspace, project: scope.project };
  const mobile = (suffix: string) => fetch(`${origin}/api/lanes${suffix}?${new URLSearchParams({ ...selection, name: 'demo' })}`, { headers: { cookie: phone } });
  assert.equal((await mobile('')).status, 200);
  for (const action of ['write', 'copy', 'reset', 'publish', 'install']) {
    assert.equal((await post(`/api/lanes/${action}?${new URLSearchParams(selection)}`, { name: 'demo' }, phone)).status, 403, action);
  }
  const lanes = laneClient(transport, selection);
  const files = { 'LANE.md': formatLane({ format: 1, summary: 'test', lane: 'demo', steps: [
    { id: 'work', run: 'session', brief: 'do.md' },
  ] }, 'work'), 'do.md': 'do it' };
  assert.deepEqual(await lanes.list(), []);
  await lanes.write('demo', files);
  assert.deepEqual((await lanes.read('demo')).files, files);
  assert.deepEqual((await (await mobile('/read')).json() as { files: LaneFiles }).files, files);
  await lanes.copy('demo', 'copy');
  assert.deepEqual(await lanes.publish('copy'), { name: 'copy', version: 1 });
  await lanes.reset('copy');
  assert.deepEqual((await lanes.list()).map(row => row.name), ['demo']);
  await lanes.install('copy', 1);
  assert.equal((await lanes.read('copy')).header.lane, 'copy');
  assert.deepEqual(installs, ['/api/v1/projects/sample/workflow-installs/copy']);
  for (const bad of [{ ...selection, workspace: root }, { ...selection, project: 'other' }]) {
    const response = await fetch(`${origin}/api/lanes?${new URLSearchParams(bad)}`, { headers: { cookie } });
    assert.equal(response.status, 403);
  }
});
