import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { LaneError, formatLane, initializeWorkspace, inspectLanes } from '@polyforge/workflow';
import { readConfig } from '@polyforge/settings/service';
import { createStation } from '../src/station.ts';
import { scenario } from '../src/faces/scenario.ts';
import { registeredFolders } from './fixtures/workspaces.ts';

const laneFiles = (name: string) => ({
  'LANE.md': formatLane({ format: 1, summary: `${name} lane`, lane: name, steps: [
    { id: 'work', run: 'session' as const, brief: 'do.md' },
  ] }, `body ${name}`),
  'do.md': `do ${name}`,
});

async function eventually(read: () => Promise<boolean>, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await read()) return;
    if (Date.now() > deadline) assert.fail('condition not met');
    await delay(20);
  }
}

test('station startup initializes registered enabled workspaces without a workflow page and production routes share the installed set', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-lanes-'));
  const workspaceRoot = join(root, 'root');
  const wsA = join(root, 'ws-a');
  const wsB = join(root, 'ws-b');
  const wsEmpty = join(root, 'ws-empty');
  const wsBad = join(root, 'ws-bad');
  const factory = join(root, 'factory');
  await mkdir(workspaceRoot);
  await mkdir(wsA);
  await mkdir(wsB);
  await mkdir(join(wsBad, '.polyforge/workflows/_installed'), { recursive: true });
  await writeFile(join(wsBad, '.polyforge/workflows/_installed/manifest.json'), '{broken');
  await mkdir(join(wsEmpty, '.polyforge/workflows/_installed'), { recursive: true });
  await writeFile(join(wsEmpty, '.polyforge/workflows/_installed/manifest.json'), JSON.stringify({ format: 1, builtins: {} }));
  await mkdir(join(factory, 'alpha'), { recursive: true });
  for (const [file, data] of Object.entries(laneFiles('alpha'))) await writeFile(join(factory, 'alpha', file), data);
  assert.equal((await inspectLanes(factory, wsA)).state, 'uninitialized');
  assert.equal((await inspectLanes(factory, wsEmpty)).state, 'empty');
  const state = join(root, 'state');
  const config = readConfig({ PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: state, PF_STATION_WORKSPACE: workspaceRoot, PF_STATION_PF: join(root, 'missing') });
  config.factoryWorkflows = factory;
  config.pfCalls = await registeredFolders(state, [wsA, wsB, wsEmpty, wsBad]);
  const adapter = { available: async () => false, start: async () => { throw new Error('unexpected session'); } };
  const station = createStation(config, { pi: adapter, claude: adapter });
  t.after(async () => { await station.close(); await rm(root, { recursive: true, force: true }); });
  const manifest = join(wsA, '.polyforge/workflows/_installed/manifest.json');
  await eventually(async () => { try { return JSON.parse(await readFile(manifest, 'utf8')).format === 1; } catch { return false; } });
  assert.equal((await inspectLanes(factory, wsA)).state, 'initialized');
  assert.ok((await inspectLanes(factory, wsA)).some(row => row.name === 'alpha'));
  assert.equal((await inspectLanes(factory, wsEmpty)).state, 'empty');
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  const address = station.server.address();
  assert.ok(address && typeof address === 'object');
  config.origin.port = String(address.port);
  const origin = config.origin.origin;
  const login = await fetch(`${origin}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ password: 'fixture' }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const request = async (method: string, path: string, data?: unknown, source = origin) => {
    const response = await fetch(origin + path, { method, headers: { cookie, origin: source,
      ...(data !== undefined && { 'content-type': 'application/json' }) }, body: data === undefined ? undefined : JSON.stringify(data) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const qs = (workspace: string) => new URLSearchParams({ workspace, project: '' }).toString();
  const list = await request('GET', `/api/lanes?${qs(wsA)}`);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.lanes.map((row: { name: string }) => row.name), ['alpha']);
  const badRow = await request('GET', `/api/lanes?${qs(wsBad)}`);
  assert.deepEqual([badRow.status, badRow.body.code], [422, 'lane-invalid']);
  await rm(join(wsBad, '.polyforge/workflows/_installed'), { recursive: true, force: true });
  const recovered = await request('GET', `/api/lanes?${qs(wsBad)}`);
  assert.equal(recovered.status, 200);
  assert.deepEqual(recovered.body.lanes.map((row: { name: string }) => row.name), ['alpha']);
  const open = await request('POST', `/api/lanes/drafts?${qs(wsA)}`, { kind: 'new', name: 'draft-a' });
  assert.equal(open.status, 200);
  const cross = await request('GET', `/api/lanes/drafts/${open.body.id}?${qs(wsB)}`);
  assert.deepEqual([cross.status, cross.body.code], [404, 'lane-not-found']);
  const updated = await request('PUT', `/api/lanes/drafts/${open.body.id}?${qs(wsA)}`, {
    ifRevision: 1, header: { format: 1, lane: 'draft-a', summary: 'saved', steps: [{ id: 'work', run: 'session', brief: 'do.md' }] },
    body: 'body draft-a', files: { 'do.md': 'do draft-a' },
  });
  assert.equal(updated.status, 200);
  const saved = await request('POST', `/api/lanes/drafts/${open.body.id}/save?${qs(wsA)}`, { ifRevision: updated.body.revision });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.header.lane, 'draft-a');
  assert.equal(saved.body.builtin, false);
  assert.deepEqual((await request('GET', `/api/lanes/drafts?${qs(wsA)}`)).body.drafts, []);
  const chatDraft = await request('POST', `/api/lanes/drafts?${qs(wsA)}`, { kind: 'new', name: 'draft-b' });
  const chat = await request('POST', `/api/lanes/drafts/${chatDraft.body.id}/chat?${qs(wsA)}`, { ifRevision: 1, message: 'hi' });
  assert.equal(chat.status, 503);
  assert.equal(chat.body.code, 'lane-unavailable');
  assert.match(chat.body.error, /模型|配置/);
  assert.equal((await request('POST', `/api/lanes/drafts?${qs(wsA)}`, { kind: 'new', name: 'draft-c', extra: true })).status, 400);
  const wrongOrigin = await request('POST', `/api/lanes/drafts?${qs(wsA)}`, { kind: 'new', name: 'draft-d' }, 'https://other.invalid');
  assert.deepEqual([wrongOrigin.status, wrongOrigin.body.ok], [403, false]);
  const fakeLanes = {
    async catalog() { return [{ name: 'alpha', version: 1 }]; },
    async catalogRead(name: string, version: number) {
      if (name === 'offline') throw new LaneError('lane-unavailable', 'registry offline');
      return { name, version, summary: 'remote lane', steps: [{ id: 'work', run: 'session' }] };
    },
  };
  const rows = new Map([['proj', { pair: { workspace: wsA, profile: 'hub', project: 'proj' }, source: { lanes: fakeLanes } }]]);
  (station.services.hubs as unknown as Map<string, unknown>).set('hub', { projects: { rows }, reconcile: async () => undefined });
  const cq = (extra: Record<string, string> = {}) => new URLSearchParams({ workspace: wsA, project: 'proj', profile: 'hub', ...extra }).toString();
  const detail = await request('GET', `/api/lanes/catalog?${cq({ name: 'alpha', version: '2' })}`);
  assert.deepEqual(detail, { status: 200, body: { detail: { name: 'alpha', version: 2, summary: 'remote lane', steps: [{ id: 'work', run: 'session' }] } } });
  assert.equal((await request('GET', `/api/lanes/catalog?${cq({ name: 'alpha', version: '0' })}`)).status, 400);
  assert.equal((await request('GET', `/api/lanes/catalog?${cq({ name: 'alpha', version: '' })}`)).status, 400);
  assert.deepEqual((await request('GET', `/api/lanes/catalog?${cq({ name: 'alpha' })}`)).body, { lanes: [{ name: 'alpha', version: 1 }] });
  assert.equal((await request('GET', `/api/lanes/catalog?${cq({ name: 'offline', version: '1' })}`)).status, 503);
});

test('scenario draft chat forwards its signal and reports unavailable drafts or models cleanly', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-draft-chat-'));
  const workspace = join(root, 'workspace');
  const factory = join(root, 'factory');
  await mkdir(workspace);
  await mkdir(factory);
  await initializeWorkspace(factory, workspace);
  const query = new URLSearchParams({ workspace, project: 'sample', profile: 'local' });
  const workflow = { workspace, factory, version: 1, project: 'sample', profile: 'local',
    hub: { async doRaw() { return Buffer.from('[]'); } } };
  let started!: () => void;
  const start = new Promise<void>(resolve => { started = resolve; });
  let seen: AbortSignal | undefined;
  const chat = {
    async modelChain() { return ['pi:fixture/model:off']; },
    async ask(input: { signal: AbortSignal }) {
      seen = input.signal;
      started();
      return await new Promise<never>((_, reject) => input.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    },
  };
  const user = { kind: 'user' } as const;
  const face = scenario({ workflow, state: join(root, 'state'), chat });
  const draft = await face.call(user, 'http POST /api/lanes/drafts', { query, body: { kind: 'new', name: 'waiting' } }) as { id: string };
  const controller = new AbortController();
  const pending = face.call(user, 'http POST /api/lanes/drafts/{id}/chat', {
    query, params: { id: draft.id }, body: { ifRevision: 1, message: 'hi' }, signal: controller.signal,
  });
  await start;
  controller.abort(new Error('gone'));
  await assert.rejects(pending, /gone|cancelled/);
  assert.equal(seen?.aborted, true);
  const offline = scenario({ workflow });
  await assert.rejects(offline.call(user, 'http GET /api/lanes/drafts', { query }), (error: { code?: string }) => error.code === 'HTTP-503');
  const noChat = scenario({ workflow, state: join(root, 'state') });
  const other = await noChat.call(user, 'http POST /api/lanes/drafts', { query, body: { kind: 'new', name: 'no-chat' } }) as { id: string };
  await assert.rejects(noChat.call(user, 'http POST /api/lanes/drafts/{id}/chat', {
    query, params: { id: other.id }, body: { ifRevision: 1, message: 'hi' },
  }), (error: { code?: string; detail?: string }) => error.code === 'HTTP-503' && /模型|配置/.test(error.detail ?? ''));
  await rm(root, { recursive: true, force: true });
});
