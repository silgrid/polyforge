import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { laneOps, type LaneFiles } from '@polyforge/contract';
import { formatLane, initializeWorkspace, LaneError } from '@polyforge/workflow';
import { executionPages } from '../../src/faces/execution.ts';
import { laneAnswer } from '../../src/faces/lane-requests.ts';
import { scenario } from '../../src/faces/scenario.ts';
import type { StationServices } from '../../src/services.ts';
import { serveRoute } from '../data-routes.ts';
import { signedIn } from './accounts-page.ts';

const origin = 'https://station.test';

const laneFiles = (name: string): LaneFiles => ({
  'LANE.md': formatLane({ format: 1, summary: `${name} lane`, lane: name, steps: [
    { id: 'work', run: 'session', brief: 'do.md' },
  ] }, `body ${name}`),
  'do.md': `do ${name}`,
});

async function productionFace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'lane-dispatch-production-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const project = 'proj';
  const profile = 'hub';
  const lanes = {
    async list() { return [{ name: 'seed' }]; },
    async listCopies() { return []; },
    async remove(name: string, options: { ifHash: string }) {
      if (options.ifHash !== undefined) throw new LaneError('lane-conflict', `lane ${name} changed since it was read; refresh and retry`);
    },
    async install() { throw new LaneError('lane-unavailable', '读取注册表归档: registry offline'); },
  };
  const rows = new Map([[project, { pair: { workspace, profile, project }, source: { lanes } }]]);
  const services = { hubs: new Map([[profile, { projects: { rows } }]]) } as unknown as StationServices;
  const pages = executionPages(services, join(root, 'factory'), name => name === workspace);
  const served = await serveRoute(t, signedIn(pages));
  return { served, query: new URLSearchParams({ workspace, project, profile }).toString() };
}

async function scenarioFace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'lane-dispatch-scenario-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const factory = join(root, 'factory');
  await mkdir(workspace);
  await mkdir(join(factory, 'seed'), { recursive: true });
  for (const [file, data] of Object.entries(laneFiles('seed'))) await writeFile(join(factory, 'seed', file), data);
  await initializeWorkspace(factory, workspace);
  const project = 'proj';
  const profile = 'hub';
  const hub = {
    async doRaw(_method: string, _path: string): Promise<Buffer | null> { throw new Error('registry offline'); },
  };
  const face = scenario({ workflow: { workspace, factory, version: 1, project, hub, profile } });
  const served = await serveRoute(t, signedIn(face.pages));
  return { served, query: new URLSearchParams({ workspace, project, profile }).toString() };
}

async function checkDispatchTable(served: Awaited<ReturnType<typeof serveRoute>>, query: string) {
  const call = (method: string, path: string, body?: unknown) =>
    served.raw(`${path}?${query}`, { method, body, headers: { origin } });
  const listed = await call('GET', '/api/lanes');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.lanes.map((row: { name: string }) => row.name), ['seed']);
  const copies = await call('GET', '/api/lanes/copies');
  assert.deepEqual([copies.status, copies.body], [200, { copies: [] }]);
  const badCopy = await call('POST', '/api/lanes/copies', { kind: 'new', name: 'added', extra: true });
  assert.deepEqual([badCopy.status, badCopy.body], [400, { error: 'Unexpected field: extra', ok: false, outcome: 'refused' }]);
  const install = await call('POST', '/api/lanes/install', { name: 'copy', version: 1 });
  assert.deepEqual([install.status, install.body],
    [502, { error: '读取注册表归档: registry offline', code: 'lane-unavailable', ok: false, outcome: 'refused' }]);
  const stale = await call('POST', '/api/lanes/remove', { name: 'added', ifHash: 'sha256:bad' });
  assert.equal(stale.status, 409);
  assert.deepEqual([stale.body.code, stale.body.ok, stale.body.outcome], ['lane-conflict', false, 'refused']);
  assert.match(stale.body.error, /refresh and retry/);
  const direct = await call('POST', '/api/lanes/write', { name: 'added', files: laneFiles('added') });
  assert.equal(direct.status, 404);
}

test('the production lane face answers list, copies, install and stale remove requests', async t => {
  const { served, query } = await productionFace(t);
  await checkDispatchTable(served, query);
});

test('the scenario lane face answers list, copies, install and stale remove requests', async t => {
  const { served, query } = await scenarioFace(t);
  await checkDispatchTable(served, query);
});

test('missing workflow session hooks answer lane-not-found', async () => {
  const lanes = { list: async () => [] } as never;
  for (const [row, body] of [[laneOps.ensureSession, { id: 'wf_0000000000000000', harness: 'pi' }], [laneOps.sessions, {}]] as const) {
    await assert.rejects(laneAnswer(row, { lanes, payload: () => body, name: String, copyId: '', query: new URLSearchParams() }),
      (error: unknown) => error instanceof LaneError && error.code === 'lane-not-found');
  }
});
