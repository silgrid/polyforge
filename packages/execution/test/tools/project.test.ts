import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commit, save, world } from './world.ts';
import type { GateWorkItem } from '@polyforge/contract/host';

const header: import('@polyforge/contract').LaneHeader = { format: 1, summary: 'Project', lane: 'project', steps: [{ id: 'finish', run: 'session', brief: 'step.md' }] };
test('project operations distinguish active reds, settlement and the latest finished batch', async t => {
  const items: GateWorkItem[] = [{ id: 'batch', status: 'done', attrs: { integration_batch: { branch: 'main', main: { r: 'a'.repeat(40) }, result: 'green', closed_at: '2026-01-01T00:00:00Z' } } }, { id: 'fix', status: 'active' }];
  const w = world(t, header, { project: async () => ({ items, branch: 'main', repos: [] }),
    async attrs(wi, value) { items.find(i => i.id === wi)!.attrs = value; } });
  const { owner, tools } = w;
  const project = 'p';
  const latest = () => tools.call(owner, '/run/release-object', { project });
  assert.equal((await latest()).batch, 'batch');
  const data = { wi: 'fix', source: 'l2', batch: 'batch', tests: [{ repo: 'r', command: 'test', unit: 'x', rerun: 'test' }] };
  await tools.call(owner, '/run/known-red', { project, action: 'open', data });
  assert.equal((await tools.call(owner, '/run/known-red', { project })).length, 1);
  await tools.call(owner, '/run/known-red', { project, action: 'close', data: { ...data, state: 'fixed' } });
  assert.equal((await tools.call(owner, '/run/known-red', { project })).length, 0);
  items.push({ id: 'new', status: 'done', attrs: { integration_batch: { branch: 'main', result: 'red', new_red: true, closed_at: '2026-02-01T00:00:00Z' } } });
  const result = await latest();
  assert.equal(result.ok, false);
  assert.equal(result.new_red, true);
});

test('landing attribution prefers records, then qualified references and target configuration', async t => {
  const w = world(t, header);
  const { tools, owner, repo, base, options } = w;
  const run = await w.start();
  save(repo, '.polyforge/landings.conf', 'ref=ticket:(\\d+)'); const first = commit(repo, 'ticket:1');
  save(repo, 'two', 'x'); commit(repo, 'p#2 ticket:3');
  save(repo, 'three', 'y'); const to = commit(repo);
  options.project = async () => ({ branch: 'main', items: [], repos: run.lane.repos, records: { [first]: ['p#7'] } });
  const result = await tools.call(owner, '/run/landings', { project: 'p', from: base, to });
  assert.equal(result.count, 3);
  assert.deepEqual(result.landings.map(l => l.tickets), [['p#7'], ['p#2', 'p#3'], []]);
});

test('wrap reports follow-ups and claims a repeated one for an encoded check', async t => {
  const reports: unknown[] = [];
  const w = world(t, header, { attrs: async (_, value) => { reports.push(value); }, followups: {
    async stepAddFollowup() { return { followup: { id: 'f', occurrences: 2, state: 'unclaimed', title: 'remember' } }; },
    async followups() { return { followups: [] }; },
    async createWorkItemStamped() { return Buffer.from('{"slug":"p#3"}'); },
  } as never });
  await w.start();
  await assert.rejects(w.tools.call(w.owner, '/run/wrap', { wi: w.wi }), /wrap/);
  save(w.dir, 'artifacts/wrap.md', 'done');
  save(w.dir, 'artifacts/wrap/wrap.json', JSON.stringify({ followups: [{ title: 'remember' }] }));
  const result = await w.tools.call(w.owner, '/run/wrap', { wi: w.wi });
  assert.deepEqual(result.encode_checks, ['p#3']);
  assert.equal(reports.length, 1);
});
