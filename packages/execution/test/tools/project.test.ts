import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commit, save, world } from './world.ts';
import type { GateWorkItem } from '@polyforge/contract/host';
import { GoRawJSON, PfError } from '@polyforge/kernel';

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

test('starting the step already awaited returns its session instead of dispatching again', async t => {
  const w = world(t, header);
  await w.start();
  const first = await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'finish' });
  const again = await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'finish' });
  assert.deepEqual(again, first);
  assert.equal(w.calls.filter(call => call.startsWith('start ')).length, 1);
});

test('wrap uses the successful handoff of this dispatch and replays its conclusion', async t => {
  const reports: unknown[] = [];
  const w = world(t, header, { attrs: async (_, patch) => { reports.push(patch); } });
  await w.start();
  const { tools, wi, owner, worker } = w;
  const wrap = () => tools.call(owner, '/run/wrap', { wi });
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'finish' });
  await tools.call(worker, '/step/handoff', { status: 'done', body: 'Release verified' });
  const result = await wrap();
  assert.equal(result.summary, 'Release verified');
  assert.deepEqual(reports, [{ wrap_report: { ...result, conclusion: 'Release verified' } }]);
  await w.guard.recover();
  assert.deepEqual(await wrap(), result);
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'finish' });
  await assert.rejects(wrap(), /wrap/);
  await tools.call(worker, '/step/handoff', { status: 'fail', body: 'Verification failed' });
  await assert.rejects(wrap(), /wrap/);
  assert.equal(reports.length, 2);
});

test('owner wrap can publish the final handoff after the done decision', async t => {
  const reports: unknown[] = [];
  const w = world(t, header, { attrs: async (_, patch) => { reports.push(patch); } });
  await w.start();
  const { tools, wi, owner, worker } = w;
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'finish' });
  await tools.call(worker, '/step/handoff', { status: 'done', body: 'Final conclusion' });
  const { step, round } = w.guard.get(wi);
  await tools.call(owner, '/run/decide', { wi, action: 'done', why: 'owner wrap', expect: { step, round } });
  await w.guard.recover();
  const result = await tools.call(owner, '/run/wrap', { wi });
  assert.equal(result.conclusion, 'Final conclusion');
  assert.deepEqual(reports, [{ wrap_report: result }]);
});

test('wrap recognizes the last done handoff while awaiting acceptance without a wrap file', async t => {
  const reports: unknown[] = [];
  const w = world(t, header, { attrs: async (_, patch) => { reports.push(patch); } });
  await w.start();
  const { tools, wi, owner, worker } = w;
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'finish' });
  await tools.call(worker, '/step/handoff', { status: 'done', body: 'Acceptance evidence complete' });
  const accepted = await tools.call(owner, '/run/decide',
    { wi, action: 'accept', why: 'delivered', expect: w.guard.get(wi) });
  assert.equal(accepted.run.awaiting, 'acceptance');
  const result = await tools.call(owner, '/run/wrap', { wi });
  assert.equal(result.summary, 'Acceptance evidence complete');
  assert.equal(result.conclusion, 'Acceptance evidence complete');
  assert.deepEqual(reports, [{ wrap_report: result }]);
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

test('ticket-butler start losing the claim only logs and raises no ticket start failure event', async t => {
  const failures: unknown[] = [], logs: string[] = [];
  const w = world(t, header, {
    resolveTicketProject: () => 'p',
    ticketStartFailed: input => failures.push(input),
    log: line => logs.push(line),
    async claim() { throw new PfError('CORE-409', 'claim is held', new GoRawJSON(JSON.stringify({ reason: 'CLAIM_HELD' }))); },
  });
  assert.deepEqual(await w.tools.call(w.owner, '/agent/start', { role: 'ticket-butler', wi: 'W1' }), { state: 'queued' });
  for (let i = 0; i < 20 && logs.length === 0; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /CORE-409\b.*claim is held/);
  assert.deepEqual(failures, []);
});
