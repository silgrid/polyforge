// carries: packages/execution/src/lane-analysis.ts apps/workstation/service/test/station-fake.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createLaneAnalysis } from '../src/lane-analysis.ts';
import { serveRoute, stubScope } from '../../../apps/workstation/service/test/data-routes.ts';
import { fakeStation, ok, refuse } from '../../../apps/workstation/service/test/station-fake.ts';

const origin = 'https://station.test';

/** A host with workspace ws mapped to cell-a·app, the lane analysis routes served alone over the in-process station. */
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-lane-analysis-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ws = join(root, 'ws');
  await mkdir(ws);
  const station = fakeStation({ root: join(root, 'station'), cells: { default: {}, 'cell-a': { server: 'http://cell-a.hub.invalid:1', workspaces: { [ws]: ['app'] } } } });
  const { scope } = stubScope([{ workspace: ws, profile: 'cell-a', project: 'app' }], [ws]);
  const served = await serveRoute(t, createLaneAnalysis({ pf: station.pf, scope }).handle);
  return { ws, station, served };
}

test('an analysis starts on the workspace\'s AIHub and project, and its record is read back through the same Cell', async t => {
  const f = await fixture(t);
  f.station.route('POST', '/lane-analysis', req => ok({ id: 'la_0123456789abcdef', state: 'running', echo: req.json() }));
  f.station.route('GET', '/lane-analysis/{id}', req => ok({ id: req.params.id, state: 'done', suggestions: [{ finding: 'F1' }] }));
  f.station.route('GET', '/lane-analysis', req => ok({ analyses: [{ id: 'la_0123456789abcdef', lane: req.query.get('lane') }] }));
  const started = await f.served.raw('/api/workflow-analyses', { method: 'POST', headers: { origin },
    body: { workspace: f.ws, profile: 'cell-a', project: 'app', lane: 'develop', version: 'v2', allProjects: true } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.deepEqual(started.body.echo, { project: 'app', lane: 'develop', version: 'v2', all_projects: true });
  assert.ok(f.station.seen.some(line => line.startsWith('cell-a|POST /lane-analysis ')), f.station.seen.join('\n'));
  const q = `workspace=${encodeURIComponent(f.ws)}&profile=cell-a`;
  const shown = await f.served.raw(`/api/workflow-analyses/la_0123456789abcdef?${q}`);
  assert.deepEqual([shown.status, shown.body.state, shown.body.suggestions.length], [200, 'done', 1]);
  const listed = await f.served.raw(`/api/workflow-analyses?${q}&project=app&lane=develop`);
  assert.deepEqual([listed.status, listed.body.analyses[0].lane], [200, 'develop']);
});

test('the routes refuse what is not the workspace\'s, a start without the page\'s Origin, and pass the station\'s refusal on', async t => {
  const f = await fixture(t);
  const start = (body: Record<string, unknown>, headers: Record<string, string> = { origin }) =>
    f.served.raw('/api/workflow-analyses', { method: 'POST', headers, body: { workspace: f.ws, profile: 'cell-a', project: 'app', lane: 'develop', ...body } });
  assert.equal((await start({}, {})).status, 403);
  assert.equal((await start({ project: 'web' })).status, 404, 'a project the workspace does not map there');
  assert.equal((await start({ profile: 'cell-b' })).status, 404);
  assert.equal((await start({ lane: 'Not A Lane' })).status, 400);
  assert.equal((await start({ workspace: '/nowhere' })).status, 404);
  f.station.route('POST', '/lane-analysis', refuse('DAEMON-503', 'this AIHub keeps no run summaries (its version predates them): upgrade it to analyze lanes'));
  const old = await start({});
  assert.equal(old.status, 503, JSON.stringify(old.body));
  assert.match(old.body.error, /没有完成车道分析.*predates/);
  assert.equal((await f.served.raw(`/api/workflow-analyses/../x?workspace=${encodeURIComponent(f.ws)}&profile=cell-a`)).status, 404);
  assert.equal((await f.served.raw(`/api/workflow-analyses/la_bad?workspace=${encodeURIComponent(f.ws)}&profile=cell-a`)).status, 404);
});
