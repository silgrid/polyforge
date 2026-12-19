import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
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
  const chatPrompts: string[] = [];
  const chat = {
    async modelChain() { return ['pi:fixture/model:off']; },
    async ask(input: { prompt: string }) {
      chatPrompts.push(input.prompt);
      return { text: JSON.stringify({ reply: 'ok', draft: null }), candidate: 'pi:fixture/model:off' };
    },
  };
  const face = scenario({ bus, mailbox: { service, scope }, workflow: {
    workspace, factory, version: 1, project: scope.project, hub, profile: scope.hub,
  }, state: join(root, 'state'), chat });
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
    ['GET', '/api/lanes/seeds'], ['GET', '/api/lanes/catalog'], ['GET', '/api/lanes/drafts'],
    ['GET', '/api/lanes/drafts/dr_0000000000000000'],
    ['POST', '/api/lanes/write', { name: 'demo', files }], ['POST', '/api/lanes/remove', { name: 'demo' }],
    ['POST', '/api/lanes/publish', { name: 'demo' }], ['POST', '/api/lanes/install', { name: 'demo', version: 1 }],
    ['POST', '/api/lanes/builtin', { name: 'seed' }], ['POST', '/api/lanes/drafts', { kind: 'new', name: 'draft' }],
    ['PUT', '/api/lanes/drafts/dr_0000000000000000', { ifRevision: 1 }],
    ['DELETE', '/api/lanes/drafts/dr_0000000000000000'], ['POST', '/api/lanes/drafts/dr_0000000000000000/save', { ifRevision: 1 }],
    ['POST', '/api/lanes/drafts/dr_0000000000000000/apply', { ifRevision: 1, proposalId: 'pr_0000000000000000' }],
    ['POST', '/api/lanes/drafts/dr_0000000000000000/chat', { ifRevision: 1, message: 'hi' }],
  ];
  for (const [method, path, data] of forbidden) {
    assert.equal((await mobile(method, path, data)).status, 403, `${method} ${path}`);
  }
  for (const path of ['/api/lanes/copy', '/api/lanes/reset']) {
    assert.equal((await request('POST', `${path}?${selectionQs}`, { name: 'demo', target: 'copy' }, cookie)).status, 404, path);
  }

  const lanes = laneClient(transport, selection);
  assert.deepEqual((await lanes.list()).map(row => row.name), ['seed']);
  const seed = await lanes.read('seed');
  assert.equal(seed.builtin, true);
  assert.equal(seed.readonly, true);
  await lanes.write('demo', files);
  assert.deepEqual((await lanes.read('demo')).files, files);
  const writePath = `/api/lanes/write?${selectionQs}`;
  const readonly = await request('POST', writePath, { name: 'seed', files: laneFiles('seed') }, cookie);
  assert.deepEqual([readonly.status, readonly.body.code], [403, 'lane-builtin-readonly']);
  const demo = await lanes.read('demo');
  const conflict = await request('POST', writePath, { name: 'demo', files, ifHash: 'sha256:bad' }, cookie);
  assert.deepEqual([conflict.status, conflict.body.code, conflict.body.ok], [409, 'lane-conflict', false]);
  assert.equal((await request('POST', `/api/lanes/remove?${selectionQs}`, { name: 'demo' }, cookie)).status, 400);
  assert.equal((await request('POST', `/api/lanes/builtin?${selectionQs}`, { name: 'seed' }, cookie)).status, 400);
  assert.equal((await request('POST', `/api/lanes/builtin?${selectionQs}`, { name: 'seed', seedHash: seed.hash, expect: 'maybe' }, cookie)).status, 400);
  const staleBuiltin = await request('POST', `/api/lanes/builtin?${selectionQs}`,
    { name: 'seed', seedHash: seed.hash, expect: 'installed', ifHash: 'sha256:bad' }, cookie);
  assert.deepEqual([staleBuiltin.status, staleBuiltin.body.code], [409, 'lane-conflict']);
  const invalid = await request('POST', writePath, { name: 'bad', files: { 'LANE.md': 'broken' } }, cookie);
  assert.deepEqual([invalid.status, invalid.body.code], [422, 'lane-invalid']);
  assert.equal((await request('POST', writePath, { name: 'demo', files, extra: true }, cookie)).status, 400);
  assert.equal((await request('POST', `/api/lanes/write?${selectionQs}`, { name: 'demo', files }, cookie, 'https://other.invalid')).status, 403);

  let draft = await lanes.openDraft({ kind: 'clone', name: 'demo-clone', source: 'demo' });
  assert.equal(draft.base?.name, 'demo');
  draft = await lanes.writeDraft(draft.id, { ifRevision: draft.revision, summary: 'cloned' });
  assert.equal(draft.revision, 2);
  const stale = await request('PUT', `/api/lanes/drafts/${draft.id}?${selectionQs}`, { ifRevision: 1, summary: 'stale' }, cookie);
  assert.deepEqual([stale.status, stale.body.code], [409, 'lane-conflict']);
  draft = await lanes.readDraft(draft.id);
  assert.equal(draft.summary, 'cloned');
  const chatted = await lanes.chatDraft(draft.id, { ifRevision: draft.revision, message: 'hi' });
  assert.equal(chatted.conversation.at(-1)?.role, 'assistant');
  assert.equal(chatPrompts.length, 1);
  const saved = await lanes.saveDraft(draft.id, { ifRevision: chatted.revision });
  assert.equal(saved.header.lane, 'demo-clone');
  assert.equal(saved.builtin, false);
  assert.ok(saved.files['do.md']);
  assert.deepEqual((await lanes.drafts()).map(item => item.name), []);
  assert.ok((await lanes.list()).some(row => row.name === 'demo-clone'));
  const temp = await lanes.openDraft({ kind: 'new', name: 'temp-draft' });
  await lanes.deleteDraft(temp.id, { ifRevision: temp.revision });
  const applyDraft = await lanes.openDraft({ kind: 'new', name: 'apply-draft' });
  const staleApply = await request('POST', `/api/lanes/drafts/${applyDraft.id}/apply?${selectionQs}`,
    { ifRevision: applyDraft.revision, proposalId: 'pr_0000000000000000' }, cookie);
  assert.deepEqual([staleApply.status, staleApply.body.code], [409, 'lane-stale']);
  const missing = await request('GET', `/api/lanes/drafts/dr_0000000000000000?${selectionQs}`, undefined, cookie);
  assert.deepEqual([missing.status, missing.body.code], [404, 'lane-not-found']);

  await lanes.remove('demo', { ifHash: demo.hash });
  await lanes.remove('seed', { ifHash: seed.hash });
  assert.deepEqual((await lanes.list()).map(row => row.name), ['demo-clone']);
  const reinstalled = await lanes.installBuiltin('seed', { seedHash: seed.hash, expect: 'absent' });
  assert.equal(reinstalled.name, 'seed');
  assert.deepEqual((await lanes.seeds()).map(row => [row.name, row.status]), [['seed', 'installed']]);
  assert.deepEqual(await lanes.catalog(), []);
  assert.deepEqual(await lanes.publish('demo-clone'), { name: 'demo-clone', version: 1 });
  assert.deepEqual(await lanes.install('copy', 1), { name: 'copy', version: 1, registered: true });
  assert.equal((await lanes.read('copy')).header.lane, 'copy');
  const failedInstall = await request('POST', `/api/lanes/install?${selectionQs}`, { name: 'retry', version: 1 }, cookie);
  assert.equal(failedInstall.status, 502);
  assert.equal(failedInstall.body.code, 'lane-unavailable');
  assert.equal(failedInstall.body.ok, false);
  assert.match(failedInstall.body.error, /project registration failed/);
  assert.equal((await lanes.read('retry')).header.lane, 'retry');
  assert.deepEqual(await lanes.install('retry', 1), { name: 'retry', version: 1, registered: true });
  assert.deepEqual(installs, ['/api/v1/projects/sample/workflow-installs/copy', '/api/v1/projects/sample/workflow-installs/retry']);

  for (const bad of [{ ...selection, workspace: root }, { ...selection, project: 'other' }, { ...selection, profile: 'other' }]) {
    const response = await request('GET', `/api/lanes?${new URLSearchParams(bad)}`, undefined, cookie);
    assert.equal(response.status, 403);
  }
  assert.equal((await request('GET', '/api/lanes', undefined, cookie)).status, 400);
});
