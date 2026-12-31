import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBus } from '@polyforge/events';
import { createMailbox, butlerAddress } from '@polyforge/messaging';
import { formatLane } from '@polyforge/workflow/host';
import { client, laneClient, ownerInbox, type CallRequest, type LaneFiles } from '@polyforge/contract';
import { readConfig } from '@polyforge/settings/host';
import { createStation } from '../src/station.ts';
import { scenario } from '../src/faces/scenario.ts';

const laneFiles = (name: string): LaneFiles => ({
  'LANE.md': formatLane({ format: 1, summary: `${name} lane`, lane: name, steps: [
    { id: 'work', run: 'session', brief: 'do.md' },
  ] }, `body ${name}`),
  'do.md': `do ${name}`,
});

test('signed-in pages answer only the owner inbox and manage the host\'s workflows through the lane client', async t => {
  const root = await mkdtemp(join(tmpdir(), 'scenario-pages-'));
  const scope = { hub: 'local', project: 'sample' };
  const bus = createBus();
  const service = createMailbox({ state: root, bus, projectOf: () => scope, admitMail: async () => assert.fail('unexpected delivery') });
  const workspace = join(root, 'workspace');
  const factory = join(root, 'factory');
  await mkdir(workspace);
  await mkdir(join(factory, 'seed'), { recursive: true });
  for (const [file, data] of Object.entries(laneFiles('seed'))) await writeFile(join(factory, 'seed', file), data);
  const face = scenario({ bus, mailbox: { service, scope }, workflow: { factory, custom: join(root, 'custom-workflows') } });
  const adapter = { available: async () => false, start: async () => { throw new Error('unexpected session'); } };
  const config = readConfig({ PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: join(root, 'state'), PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'missing') });
  const station = createStation({ config, adapters: { pi: adapter, claude: adapter }, bus, resourceRoots: { cgroup: root, proc: root }, face });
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

  for (const [method, path, data, device = 403] of [
    ['GET', '/api/local-agents', undefined, 200], ['GET', '/api/local-agents/show?to=user:owner@localhost'], ['GET', '/api/aihub-agents?session=missing', undefined, 404],
    ['GET', '/api/agent-rounds/missing'], ['POST', '/api/agent-rounds/missing/done', { done: true }],
  ] as [string, string, unknown?, number?][]) {
    assert.equal((await request(method, path, data)).status, 401, `unauthenticated ${method} ${path}`);
    assert.equal((await request(method, path, data, phone)).status, device, `device ${method} ${path}`);
  }
  const localAgents = await request('GET', '/api/local-agents', undefined, cookie);
  assert.equal(localAgents.status, 200);
  assert.deepEqual(localAgents.body.self, { kind: 'user', role: 'user', address: 'user:owner@localhost' });
  assert.deepEqual(localAgents.body.agents, []);
  const { store } = station.services.sessions;
  const [titled, asked, fresh, wrote] = [1, 2, 3, 4].map(() => store.create('pi', workspace));
  store.update(titled!, { title: '改登录页', firstMessage: '帮我改' });
  store.update(asked!, { firstMessage: '看看这个报错', inFlight: true });
  const waits = await station.services.mailbox.local({ kind: 'agent', address: `session:${wrote!.id}` })
    .send({ to: 'user:owner@localhost', text: 'from a session' });
  const rounds = async (session: string) => (await request('GET', '/api/agent-rounds?pending=5&done=5', undefined, session)).body.groups;
  const [round] = (await rounds(cookie)).pending.rows;
  assert.deepEqual([round.id, round.title, round.from.session, round.to], [waits.id, 'from a session', wrote!.id, { mine: true }]);
  assert.equal((await request('GET', `/api/agent-rounds/${round.id}`, undefined, cookie)).body.letters[0].text, 'from a session');
  assert.deepEqual([(await rounds(phone)).pending.rows[0].id, (await rounds(phone)).local], [round.id, undefined]);
  assert.equal((await request('POST', `/api/agent-rounds/${round.id}/done`, { done: true }, cookie)).status, 200);
  assert.deepEqual([(await rounds(cookie)).pending.total, (await rounds(cookie)).done.rows[0].id], [0, round.id]);
  const agents = (await request('GET', '/api/local-agents', undefined, cookie)).body.agents as Record<string, unknown>[];
  assert.equal(agents.length, 2);
  assert.deepEqual((await request('GET', '/api/local-agents', undefined, phone)).body, { self: localAgents.body.self, agents });
  const names = new Map((await request('GET', '/api/sessions', undefined, cookie)).body.sessions
    .map((row: { id: string; name: string }) => [`agent:${row.id}@localhost`, row.name]));
  assert.deepEqual(agents.map(row => row.name), agents.map(row => names.get(row.address)));
  const byID = new Map(agents.map(row => [row.address, [row.name, row.title, row.state]]));
  assert.deepEqual([titled, asked, fresh, wrote].map(session => byID.get(`agent:${session!.id}@localhost`)), [
    ['改登录页', '改登录页', 'idle'], ['看看这个报错', undefined, 'idle'], undefined, undefined,
  ]);

  const mobile = (method: string, path: string, data?: unknown) =>
    request(method, path, data, phone);
  assert.equal((await mobile('GET', '/api/lanes')).status, 200);
  const mobileRead = await request('GET', '/api/lanes/read?name=seed', undefined, phone);
  assert.equal(mobileRead.status, 200);
  assert.deepEqual(mobileRead.body.files, laneFiles('seed'));
  const mobileTrial = await mobile('GET', '/api/lanes/trial?name=seed');
  assert.deepEqual([mobileTrial.status, mobileTrial.body], [200, { ok: false, missing: true, paths: [], problems: [] }]);
  const files = laneFiles('demo');
  const forbidden: [string, string, unknown?][] = [
    ['POST', '/api/lanes/remove', { name: 'demo' }],
    ['GET', '/api/lanes/copies'], ['POST', '/api/lanes/copies', { kind: 'new', name: 'copy' }],
    ['GET', '/api/lanes/copies/wf_0000000000000000'], ['PUT', '/api/lanes/copies/wf_0000000000000000', { path: 'LANE.md', content: 'x' }],
    ['DELETE', '/api/lanes/copies/wf_0000000000000000'], ['POST', '/api/lanes/copies/wf_0000000000000000/save', {}],
    ['GET', '/api/lanes/copies/wf_0000000000000000/trial'], ['GET', '/api/lanes/versions'], ['GET', '/api/lanes/versions/content'],
    ['POST', '/api/lanes/versions/start', { name: 'demo', version: '1' }],
    ['POST', '/api/lanes/versions/use', { name: 'demo', version: '1' }],
    ['POST', '/api/lanes/versions/keep', { name: 'demo' }],
  ];
  for (const [method, path, data] of forbidden) assert.equal((await mobile(method, path, data)).status, 403, `${method} ${path}`);
  for (const path of ['/api/lanes/copy', '/api/lanes/reset', '/api/lanes/write', '/api/lanes/drafts', '/api/lanes/drafts/dr_0000000000000000',
    '/api/lanes/seeds', '/api/lanes/publish', '/api/lanes/builtin']) {
    const response = await request('POST', path, { name: 'demo' }, cookie);
    assert.equal(response.status, 404, `retired ${path}`);
  }
  assert.equal((await request('GET', '/api/lanes/versions?name=seed', undefined, cookie)).status, 200);

  const lanes = laneClient(transport);
  assert.deepEqual((await lanes.list()).map(row => row.name), ['seed']);
  const seed = await lanes.read('seed');
  assert.deepEqual([seed.builtin, 'readonly' in seed], [true, false]);
  const copy = await lanes.openCopy({ kind: 'new', name: 'demo', summary: 'demo lane' });
  assert.match(copy.id, /^wf_[0-9a-f]{16}$/);
  assert.deepEqual((await lanes.readCopy(copy.id)).errors, []);
  const unfinished = await request('POST', `/api/lanes/copies/${copy.id}/save`, {}, cookie);
  assert.deepEqual([unfinished.status, unfinished.body.code, unfinished.body.error], [422, 'lane-invalid', 'LANE.md 格式错误：steps']);
  let written = await lanes.writeCopy(copy.id, { ifHash: copy.hash, path: 'LANE.md', content: files['LANE.md']! });
  written = await lanes.writeCopy(copy.id, { ifHash: written.hash, path: 'do.md', content: files['do.md']! });
  const staleCopy = await request('PUT', `/api/lanes/copies/${copy.id}`, { ifHash: copy.hash, path: 'do.md', content: 'stale' }, cookie);
  assert.deepEqual([staleCopy.status, staleCopy.body.code], [409, 'lane-conflict']);
  assert.ok((await lanes.copies()).some(row => row.id === copy.id && row.name === 'demo'));
  const saved = await lanes.saveCopy(copy.id);
  assert.deepEqual([saved.header.lane, saved.builtin, 'readonly' in saved], ['demo', false, false]);
  assert.match(saved.versionLabel, /^\d{8}\.1$/);
  assert.ok((await lanes.list()).some(row => row.name === 'demo' && row.id === copy.id));
  const versions = await lanes.versions('demo');
  assert.equal(versions.length, 1);
  const version = await lanes.versionContent('demo', versions[0]!.label);
  assert.deepEqual([version.files, version.header.lane], [files, 'demo']);
  const missingVersion = await request('GET', '/api/lanes/versions/content?name=demo&version=missing', undefined, cookie);
  assert.deepEqual([missingVersion.status, missingVersion.body.code], [404, 'lane-not-found']);
  const conflict = await request('POST', '/api/lanes/remove', { name: 'demo', ifHash: 'sha256:bad' }, cookie);
  assert.deepEqual([conflict.status, conflict.body.code, conflict.body.ok], [409, 'lane-conflict', false]);
  assert.equal((await request('POST', '/api/lanes/remove', { name: 'demo' }, cookie)).status, 400);
  assert.equal((await request('POST', '/api/lanes/copies', { kind: 'new', name: 'bad', extra: true }, cookie)).status, 400);
  assert.equal((await request('POST', '/api/lanes/copies', { kind: 'new', name: 'wrong-origin' }, cookie, 'https://other.invalid')).status, 403);
  assert.equal((await request('POST', '/api/lanes/copies', { kind: 'maybe', name: 'bad' }, cookie)).status, 400);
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
  const missing = await request('GET', '/api/lanes/copies/wf_0000000000000000', undefined, cookie);
  assert.deepEqual([missing.status, missing.body.code], [404, 'lane-not-found']);
  const current = await lanes.read('demo');
  await lanes.remove('demo', { ifHash: current.hash });
  const builtin = await request('POST', '/api/lanes/remove', { name: 'seed', ifHash: seed.hash }, cookie);
  assert.deepEqual([builtin.status, builtin.body.code, builtin.body.outcome], [403, 'lane-builtin-readonly', 'refused']);
  assert.deepEqual((await lanes.list()).map(row => row.name), ['seed']);
  assert.equal((await request('GET', `/api/lanes/copies/${copy.id}`, undefined, cookie)).status, 404);
  const clone = await lanes.openCopy({ kind: 'clone', name: 'demo-clone', source: 'seed' });
  assert.equal(clone.kind, 'clone');
  await lanes.writeCopy(clone.id, { path: 'do.md', content: 'clone do\n' });
  await lanes.writeCopy(clone.id, { path: 'trial.yaml', content: 'normal: [work]\nrework: 不返工\nfailed: [{work: {status: fail}}, ask]\nempty: [ask]\n' });
  assert.equal((await lanes.trialCopy(clone.id)).ok, true);
  await lanes.saveCopy(clone.id);
  assert.deepEqual((await lanes.trial('demo-clone')).paths.map(p => p.status), ['pass', 'na', 'pass', 'pass']);
  await lanes.writeCopy(clone.id, { path: 'LANE.md', content: 'broken' });
  const unreadable = await request('GET', `/api/lanes/copies/${clone.id}/trial`, undefined, cookie);
  assert.deepEqual([unreadable.status, unreadable.body.code], [422, 'lane-invalid']);
  assert.deepEqual((await lanes.list()).map(row => row.name), ['demo-clone', 'seed']);

  const seedEdit = await lanes.openCopy({ kind: 'edit', name: 'seed' });
  await lanes.writeCopy(seedEdit.id, { path: 'do.md', content: 'seed local 1\n' });
  const seedV1 = await lanes.saveCopy(seedEdit.id);
  assert.deepEqual([seedV1.builtin, seedV1.customized], [false, true]);
  await lanes.writeCopy(seedEdit.id, { path: 'do.md', content: 'seed local 1b\n' });
  const seedOver = await lanes.saveCopy(seedEdit.id, { overwrite: true });
  assert.equal(seedOver.versionLabel, seedV1.versionLabel);
  assert.equal((await lanes.versions('seed')).length, 1);
  const seedBack = await lanes.useVersion('seed');
  assert.equal(seedBack.builtin, true);
  await lanes.useVersion('seed', seedV1.versionLabel);
  await writeFile(join(factory, 'seed/do.md'), 'seed official 2\n');
  assert.equal((await lanes.read('seed')).news, true);
  await lanes.keepMine('seed');
  assert.equal((await lanes.read('seed')).news, undefined);
});
