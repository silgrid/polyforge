import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatLane } from '@polyforge/workflow/host';
import { readConfig } from '@polyforge/settings/host';
import { createStation } from '../src/station.ts';
import { registeredFolders } from './fixtures/workspaces.ts';

const laneFiles = (name: string) => ({
  'LANE.md': formatLane({ format: 1, summary: `${name} lane`, lane: name, steps: [
    { id: 'work', run: 'session' as const, brief: 'do.md' },
  ] }, `body ${name}`),
  'do.md': `do ${name}`,
});

test('station startup clears what a cut-off save left, reads and writes nothing in a workspace, and serves one lane set', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-lanes-'));
  const workspaceRoot = join(root, 'root'), ws = join(root, 'ws'), factory = join(root, 'factory'), custom = join(root, 'data/custom-workflows');
  await mkdir(workspaceRoot);
  const old = join(ws, '.polyforge/workflows');
  await mkdir(join(old, '_installed'), { recursive: true });
  await writeFile(join(old, '_installed/manifest.json'), '{broken');
  await mkdir(join(old, 'beta'));
  for (const [file, data] of Object.entries(laneFiles('beta'))) await writeFile(join(old, 'beta', file), data);
  await mkdir(join(factory, 'alpha'), { recursive: true });
  for (const [file, data] of Object.entries(laneFiles('alpha'))) await writeFile(join(factory, 'alpha', file), data);
  const orphan = join(custom, '_drafts/wf_aaaaaaaaaaaaaaaa');
  await mkdir(orphan, { recursive: true });
  const state = join(root, 'state');
  const config = readConfig({ PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: state, PF_STATION_WORKSPACE: workspaceRoot, PF_STATION_PF: join(root, 'missing') });
  config.factoryWorkflows = factory;
  config.customWorkflows = custom;
  config.pfCalls = await registeredFolders(state, [ws]);
  const adapter = { available: async () => false, start: async () => { throw new Error('unexpected session'); } };
  const station = createStation({ config, adapters: { pi: adapter, claude: adapter } });
  t.after(async () => { await station.close(); await rm(root, { recursive: true, force: true }); });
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
  const list = await request('GET', '/api/lanes');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.lanes.map((row: { name: string }) => row.name), ['alpha']);
  assert.equal(existsSync(orphan), false);
  assert.deepEqual([(await readdir(join(ws, '.polyforge'))), (await readdir(old)).sort()], [['workflows'], ['_installed', 'beta']]);
  const open = await request('POST', '/api/lanes/copies', { kind: 'new', name: 'copy-a', summary: 'copy' });
  assert.equal(open.status, 200);
  assert.match(open.body.id, /^wf_[0-9a-f]{16}$/);
  const valid = laneFiles('copy-a');
  const lane = await request('PUT', `/api/lanes/copies/${open.body.id}`, { ifHash: open.body.hash, path: 'LANE.md', content: valid['LANE.md'] });
  const brief = await request('PUT', `/api/lanes/copies/${open.body.id}`, { ifHash: lane.body.hash, path: 'do.md', content: valid['do.md'] });
  assert.deepEqual([lane.status, brief.status], [200, 200]);
  const stale = await request('PUT', `/api/lanes/copies/${open.body.id}`, { ifHash: lane.body.hash, path: 'do.md', content: 'stale' });
  assert.deepEqual([stale.status, stale.body.code], [409, 'lane-conflict']);
  assert.equal((await request('GET', `/api/lanes/copies/${open.body.id}`)).body.files['do.md'], 'do copy-a');
  assert.ok((await request('GET', '/api/lanes/copies')).body.copies.some((row: { id: string }) => row.id === open.body.id));
  const staleSave = await request('POST', `/api/lanes/copies/${open.body.id}/save`, { ifHash: lane.body.hash });
  assert.deepEqual([staleSave.status, staleSave.body.code], [409, 'lane-conflict']);
  const saved = await request('POST', `/api/lanes/copies/${open.body.id}/save`, { ifHash: brief.body.hash });
  assert.deepEqual([saved.status, saved.body.header.lane, saved.body.builtin], [200, 'copy-a', false]);
  const versions = await request('GET', '/api/lanes/versions?name=copy-a');
  assert.equal(versions.body.versions.length, 1);
  const content = await request('GET', `/api/lanes/versions/content?name=copy-a&version=${encodeURIComponent(versions.body.versions[0].label)}`);
  assert.equal(content.body.version.files['do.md'], 'do copy-a');
  const restarted = await request('POST', '/api/lanes/versions/start', { name: 'copy-a', version: versions.body.versions[0].label });
  assert.deepEqual([restarted.status, restarted.body.id], [200, open.body.id]);
  const temp = await request('POST', '/api/lanes/copies', { kind: 'new', name: 'temp-copy' });
  assert.equal((await request('DELETE', `/api/lanes/copies/${temp.body.id}`)).status, 200);
  assert.equal((await request('GET', `/api/lanes/copies/${temp.body.id}`)).status, 404);
  assert.equal((await request('POST', '/api/lanes/copies', { kind: 'new', name: 'draft-c', extra: true })).status, 400);
  const wrongOrigin = await request('POST', '/api/lanes/copies', { kind: 'new', name: 'draft-d' }, 'https://other.invalid');
  assert.deepEqual([wrongOrigin.status, wrongOrigin.body.ok], [403, false]);
  for (const path of ['/api/lanes/write', '/api/lanes/drafts']) assert.equal((await request('POST', path, { name: 'copy-a' })).status, 404, path);
  assert.equal((await request('POST', '/api/lanes/remove', { name: 'copy-a' })).status, 400);
  assert.equal((await request('POST', '/api/lanes/remove', { name: 'copy-a', ifHash: saved.body.hash })).status, 200);
  assert.equal((await request('GET', `/api/lanes/copies/${open.body.id}`)).status, 404);
  assert.equal((await request('GET', '/api/lanes/catalog')).status, 404);
  assert.equal((await request('POST', '/api/lanes/install', { name: 'alpha', version: 1 })).status, 404);

  const editBuiltin = await request('POST', '/api/lanes/copies', { kind: 'edit', name: 'alpha' });
  assert.equal(editBuiltin.status, 200);
  assert.equal(editBuiltin.body.canOverwrite, false);
  assert.equal((await request('POST', `/api/lanes/copies/${editBuiltin.body.id}/save`, { overwrite: true })).status, 409);
  await request('PUT', `/api/lanes/copies/${editBuiltin.body.id}`, { path: 'do.md', content: 'alpha local\n' });
  const savedBuiltin = await request('POST', `/api/lanes/copies/${editBuiltin.body.id}/save`, {});
  assert.deepEqual([savedBuiltin.status, savedBuiltin.body.customized], [200, true]);
  assert.equal((await request('POST', '/api/lanes/remove', { name: 'alpha', ifHash: savedBuiltin.body.hash })).status, 403);
  const overwrittenCopy = await request('PUT', `/api/lanes/copies/${editBuiltin.body.id}`, { path: 'do.md', content: 'alpha local overwritten\n' });
  const staleOverwrite = await request('POST', `/api/lanes/copies/${editBuiltin.body.id}/save`, { overwrite: true, ifHash: savedBuiltin.body.hash });
  assert.deepEqual([staleOverwrite.status, staleOverwrite.body.code], [409, 'lane-conflict']);
  const overwrittenBuiltin = await request('POST', `/api/lanes/copies/${editBuiltin.body.id}/save`, { overwrite: true, ifHash: overwrittenCopy.body.hash });
  assert.deepEqual([overwrittenBuiltin.status, overwrittenBuiltin.body.versionLabel], [200, savedBuiltin.body.versionLabel]);
  assert.equal((await request('GET', '/api/lanes/versions/content?name=alpha&version=official')).body.version.files['do.md'], 'do alpha');
  assert.equal((await request('POST', '/api/lanes/versions/use', { name: 'alpha' })).body.builtin, true);
  assert.equal((await request('POST', '/api/lanes/versions/use', { name: 'alpha', version: savedBuiltin.body.versionLabel })).body.files['do.md'], 'alpha local overwritten\n');
  await writeFile(join(factory, 'alpha/do.md'), 'do alpha v2');
  assert.equal((await request('GET', '/api/lanes/read?name=alpha')).body.news, true);
  assert.equal((await request('GET', '/api/lanes/versions/content?name=alpha&version=seen')).body.version.files['do.md'], 'do alpha');
  assert.equal((await request('POST', '/api/lanes/versions/keep', { name: 'alpha' })).status, 200);
  assert.equal((await request('GET', '/api/lanes/read?name=alpha')).body.news, undefined);
});
