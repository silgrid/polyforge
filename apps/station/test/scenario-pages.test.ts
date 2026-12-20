import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBus } from '@polyforge/events';
import { createMailbox, butlerAddress } from '@polyforge/messaging';
import { formatLane, initializeWorkspace } from '@polyforge/workflow';
import { client, laneClient, ownerInbox, type CallRequest, type LaneFiles } from '@polyforge/contract';
import { readConfig } from '@polyforge/settings/service';
import { createStation } from '../src/station.ts';
import { scenario } from '../src/faces/scenario.ts';

const laneFiles = (name: string): LaneFiles => ({
  'LANE.md': formatLane({ format: 1, summary: `${name} lane`, lane: name, steps: [
    { id: 'work', run: 'session', brief: 'do.md' },
  ] }, `body ${name}`),
  'do.md': `do ${name}`,
});

test('signed-in pages answer only the owner inbox and manage the selected workspace through the lane client', async t => {
  const root = await mkdtemp(join(tmpdir(), 'scenario-pages-'));
  const scope = { hub: 'local', project: 'sample' };
  const bus = createBus();
  const service = createMailbox({ state: root, bus, projectOf: () => scope, deliver: async () => assert.fail('unexpected delivery') });
  const workspace = join(root, 'workspace');
  const factory = join(root, 'factory');
  await mkdir(workspace);
  await mkdir(join(factory, 'seed'), { recursive: true });
  for (const [file, data] of Object.entries(laneFiles('seed'))) await writeFile(join(factory, 'seed', file), data);
  await initializeWorkspace(factory, workspace);
  const installs: string[] = [];
  let failRetry = true;
  const hub = { async doRaw(method: string, path: string) {
    if (path === '/api/v1/workflows' && method === 'GET') return Buffer.from('[]');
    if (method === 'GET' && /\/versions\/\d+$/.test(path)) {
      const name = decodeURIComponent(path.split('/')[4]!);
      return Buffer.from(JSON.stringify(laneFiles(name)));
    }
    if (method === 'POST' && path.endsWith('/versions')) {
      const name = decodeURIComponent(path.split('/')[4]!);
      return Buffer.from(JSON.stringify({ name, version: 1 }));
    }
    if (method === 'PUT') {
      if (path.includes('/retry') && failRetry) { failRetry = false; throw new Error('project registry offline'); }
      installs.push(path);
      return Buffer.from('{}');
    }
    throw new Error(`unexpected hub request ${method} ${path}`);
  } };
  const face = scenario({ bus, mailbox: { service, scope }, workflow: {
    workspace, factory, version: 1, project: scope.project, hub, profile: scope.hub,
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
  const request = async (method: string, path: string, data?: unknown, cookie = '', source = origin) => {
    const response = await fetch(origin + path, {
      method, headers: { ...(cookie && { cookie }), origin: source, ...(data !== undefined && { 'content-type': 'application/json' }) },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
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
    const result = await fetch(origin + path, {
      method, signal,
      headers: { cookie, origin, ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (result.status !== 200) assert.fail(`${method} ${path}: ${result.status} ${await result.text()}`);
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

  for (const [method, path, data] of [
    ['GET', '/api/local-agents'], ['GET', '/api/local-agents/show?to=user:owner@localhost'],
    ['GET', '/api/local-messages'], ['POST', '/api/local-messages', { to: 'user:owner@localhost', text: 'local' }],
    ['POST', '/api/local-messages/reply', { id: 'missing', text: 'local' }], ['GET', '/api/local-messages/status?id=missing'],
  ] as [string, string, unknown?][]) {
    assert.equal((await request(method, path, data)).status, 401, `unauthenticated ${method} ${path}`);
    assert.equal((await request(method, path, data, phone)).status, 403, `device ${method} ${path}`);
  }
  const localAgents = await request('GET', '/api/local-agents', undefined, cookie);
  assert.equal(localAgents.status, 200);
  assert.deepEqual(localAgents.body.self, { kind: 'user', role: 'user', address: 'user:owner@localhost' });
  assert.deepEqual(localAgents.body.agents, []);
  const localSent = await request('POST', '/api/local-messages', { to: 'user:owner@localhost', text: 'local hello' }, cookie);
  assert.equal(localSent.status, 200);
  assert.equal(localSent.body.from, 'user:owner@localhost');
  assert.equal(localSent.body.to, 'user:owner@localhost');
  assert.equal(localSent.body.state, 'delivered');
  const localInbox = await request('GET', '/api/local-messages', undefined, cookie);
  assert.equal(localInbox.status, 200);
  assert.ok(localInbox.body.messages.some((row: { id: string; text: string }) => row.id === localSent.body.id && row.text === 'local hello'));

  const selection = { workspace, project: scope.project, profile: scope.hub };
  const selectionQs = new URLSearchParams(selection);
  const mobile = (method: string, path: string, data?: unknown) =>
    request(method, `${path}?${selectionQs}`, data, phone);
  assert.equal((await mobile('GET', '/api/lanes')).status, 200);
  const readQ = new URLSearchParams({ ...selection, name: 'seed' });
  const mobileRead = await request('GET', `/api/lanes/read?${readQ}`, undefined, phone);
  assert.equal(mobileRead.status, 200);
  assert.deepEqual(mobileRead.body.files, laneFiles('seed'));
  const files = laneFiles('demo');
  const forbidden: [string, string, unknown?][] = [
    ['GET', '/api/lanes/seeds'], ['GET', '/api/lanes/catalog'],
    ['POST', '/api/lanes/remove', { name: 'demo' }],
    ['POST', '/api/lanes/publish', { name: 'demo' }], ['POST', '/api/lanes/install', { name: 'demo', version: 1 }],
    ['POST', '/api/lanes/builtin', { name: 'seed' }],
    ['GET', '/api/lanes/copies'], ['POST', '/api/lanes/copies', { kind: 'new', name: 'copy' }],
    ['GET', '/api/lanes/copies/wf_0000000000000000'], ['PUT', '/api/lanes/copies/wf_0000000000000000', { path: 'LANE.md', content: 'x' }],
    ['DELETE', '/api/lanes/copies/wf_0000000000000000'], ['POST', '/api/lanes/copies/wf_0000000000000000/save', {}],
    ['GET', '/api/lanes/versions'], ['GET', '/api/lanes/versions/content'],
    ['POST', '/api/lanes/versions/start', { name: 'demo', version: '1' }],
  ];
  for (const [method, path, data] of forbidden) assert.equal((await mobile(method, path, data)).status, 403, `${method} ${path}`);
  for (const path of ['/api/lanes/copy', '/api/lanes/reset', '/api/lanes/write', '/api/lanes/drafts', '/api/lanes/drafts/dr_0000000000000000']) {
    const response = await request('POST', `${path}?${selectionQs}`, { name: 'demo' }, cookie);
    assert.equal(response.status, 404, `retired ${path}`);
  }
  assert.equal((await request('GET', `/api/lanes/versions?${selectionQs}&name=seed`, undefined, cookie)).status, 200);

  const lanes = laneClient(transport, selection);
  assert.deepEqual((await lanes.list()).map(row => row.name), ['seed']);
  const seed = await lanes.read('seed');
  assert.deepEqual([seed.builtin, seed.readonly], [true, true]);
  const copy = await lanes.openCopy({ kind: 'new', name: 'demo', summary: 'demo lane' });
  assert.match(copy.id, /^wf_[0-9a-f]{16}$/);
  assert.ok((await lanes.readCopy(copy.id)).errors.length > 0);
  let written = await lanes.writeCopy(copy.id, { ifHash: copy.hash, path: 'LANE.md', content: files['LANE.md']! });
  written = await lanes.writeCopy(copy.id, { ifHash: written.hash, path: 'do.md', content: files['do.md']! });
  const staleCopy = await request('PUT', `/api/lanes/copies/${copy.id}?${selectionQs}`, { ifHash: copy.hash, path: 'do.md', content: 'stale' }, cookie);
  assert.deepEqual([staleCopy.status, staleCopy.body.code], [409, 'lane-conflict']);
  assert.ok((await lanes.copies()).some(row => row.id === copy.id && row.name === 'demo'));
  const saved = await lanes.saveCopy(copy.id);
  assert.deepEqual([saved.header.lane, saved.builtin, saved.readonly], ['demo', false, false]);
  assert.match(saved.versionLabel, /^\d{8}\.1$/);
  assert.ok((await lanes.list()).some(row => row.name === 'demo' && row.id === copy.id));
  const versions = await lanes.versions('demo');
  assert.equal(versions.length, 1);
  const version = await lanes.versionContent('demo', versions[0]!.label);
  assert.deepEqual([version.files, version.header.lane], [files, 'demo']);
  const missingVersion = await request('GET', `/api/lanes/versions/content?${selectionQs}&name=demo&version=missing`, undefined, cookie);
  assert.deepEqual([missingVersion.status, missingVersion.body.code], [404, 'lane-not-found']);
  const conflict = await request('POST', `/api/lanes/remove?${selectionQs}`, { name: 'demo', ifHash: 'sha256:bad' }, cookie);
  assert.deepEqual([conflict.status, conflict.body.code, conflict.body.ok], [409, 'lane-conflict', false]);
  assert.equal((await request('POST', `/api/lanes/remove?${selectionQs}`, { name: 'demo' }, cookie)).status, 400);
  assert.equal((await request('POST', `/api/lanes/builtin?${selectionQs}`, { name: 'seed' }, cookie)).status, 400);
  assert.equal((await request('POST', `/api/lanes/builtin?${selectionQs}`, { name: 'seed', seedHash: seed.hash, expect: 'maybe' }, cookie)).status, 400);
  const staleBuiltin = await request('POST', `/api/lanes/builtin?${selectionQs}`, { name: 'seed', seedHash: seed.hash, expect: 'installed', ifHash: 'sha256:bad' }, cookie);
  assert.deepEqual([staleBuiltin.status, staleBuiltin.body.code], [409, 'lane-conflict']);
  assert.equal((await request('POST', `/api/lanes/copies?${selectionQs}`, { kind: 'new', name: 'bad', extra: true }, cookie)).status, 400);
  assert.equal((await request('POST', `/api/lanes/copies?${selectionQs}`, { kind: 'new', name: 'wrong-origin' }, cookie, 'https://other.invalid')).status, 403);
  assert.equal((await request('POST', `/api/lanes/copies?${selectionQs}`, { kind: 'maybe', name: 'bad' }, cookie)).status, 400);
  await lanes.writeCopy(copy.id, { ifHash: saved.hash, path: 'do.md', content: 'changed do\n' });
  await lanes.saveCopy(copy.id);
  assert.equal((await lanes.versions('demo')).length, 2);
  const started = await lanes.startFromVersion('demo', versions[0]!.label);
  assert.deepEqual([started.id, (await lanes.readCopy(copy.id)).files], [copy.id, files]);
  await lanes.writeCopy(copy.id, { path: 'LANE.md', content: laneFiles('renamed')['LANE.md']! });
  await lanes.writeCopy(copy.id, { path: 'do.md', content: laneFiles('renamed')['do.md']! });
  assert.equal((await lanes.saveCopy(copy.id)).header.lane, 'renamed');
  assert.ok(!(await lanes.list()).some(row => row.name === 'demo') && (await lanes.list()).some(row => row.name === 'renamed'));
  await lanes.writeCopy(copy.id, { path: 'do.md', content: 'back to demo\n' });
  await lanes.writeCopy(copy.id, { path: 'LANE.md', content: files['LANE.md']! });
  await lanes.saveCopy(copy.id);
  assert.ok((await lanes.list()).some(row => row.name === 'demo'));
  const temp = await lanes.openCopy({ kind: 'new', name: 'temp-copy' });
  await lanes.discardCopy(temp.id);
  assert.equal((await lanes.copies()).some(row => row.id === temp.id), false);
  const missing = await request('GET', `/api/lanes/copies/wf_0000000000000000?${selectionQs}`, undefined, cookie);
  assert.deepEqual([missing.status, missing.body.code], [404, 'lane-not-found']);
  const current = await lanes.read('demo');
  await lanes.remove('demo', { ifHash: current.hash });
  await lanes.remove('seed', { ifHash: seed.hash });
  assert.deepEqual((await lanes.list()).map(row => row.name), []);
  assert.equal((await request('GET', `/api/lanes/copies/${copy.id}?${selectionQs}`, undefined, cookie)).status, 404);
  assert.equal((await lanes.installBuiltin('seed', { seedHash: seed.hash, expect: 'absent' })).name, 'seed');
  assert.deepEqual((await lanes.seeds()).map(row => [row.name, row.status]), [['seed', 'installed']]);
  assert.deepEqual(await lanes.catalog(), []);
  const clone = await lanes.openCopy({ kind: 'clone', name: 'demo-clone', source: 'seed' });
  assert.equal(clone.kind, 'clone');
  await lanes.writeCopy(clone.id, { path: 'do.md', content: 'clone do\n' });
  await lanes.saveCopy(clone.id);
  assert.deepEqual(await lanes.publish('demo-clone'), { name: 'demo-clone', version: 1 });
  assert.deepEqual(await lanes.install('copy', 1), { name: 'copy', version: 1, registered: true });
  assert.equal((await lanes.read('copy')).header.lane, 'copy');
  const failedInstall = await request('POST', `/api/lanes/install?${selectionQs}`, { name: 'retry', version: 1 }, cookie);
  assert.deepEqual([failedInstall.status, failedInstall.body.code, failedInstall.body.ok], [502, 'lane-unavailable', false]);
  assert.match(failedInstall.body.error, /project registration failed/);
  assert.equal((await lanes.read('retry')).header.lane, 'retry');
  assert.deepEqual(await lanes.install('retry', 1), { name: 'retry', version: 1, registered: true });
  assert.deepEqual(installs, ['/api/v1/projects/sample/workflow-installs/copy', '/api/v1/projects/sample/workflow-installs/retry']);
  for (const bad of [{ ...selection, workspace: root }, { ...selection, project: 'other' }, { ...selection, profile: 'other' }]) assert.equal((await request('GET', `/api/lanes?${new URLSearchParams(bad)}`, undefined, cookie)).status, 403);
  assert.equal((await request('GET', '/api/lanes', undefined, cookie)).status, 400);
});
