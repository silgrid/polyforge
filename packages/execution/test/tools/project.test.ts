import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pullRequests } from '@polyforge/execution';
import { commit, git, save, world } from './world.ts';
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

test('a landing keeps the ticket of another project that shares the repository', async t => {
  const { tools, owner, repo, base, options, start } = world(t, header);
  const run = await start();
  const cases: [string, string[]][] = [
    ['a#13: fix', ['a#13']],
    ['Merge a#14: more', ['a#14']],
    ['Merge pull request #9 from x/y\n\na#15: the title in the body', ['a#15']],
    ['a#13: adapt\n\nafter b#5', ['a#13', 'b#5']],
    ['issue#5: at the start', ['issue#5']],
    ['fix, see issue#5', []],
    ['plain', []],
    ['b#2: mine', ['b#2']],
    ['mine, see b#3', ['b#3']],
  ];
  let to = '';
  for (const [i, [message]] of cases.entries()) { save(repo, `file${i}`, 'x'); to = commit(repo, message); }
  options.project = async () => ({ branch: 'main', items: [], repos: run.lane.repos, records: {} });
  const { landings } = await tools.call(owner, '/run/landings', { project: 'b', from: base, to });
  assert.deepEqual(landings.map(l => l.tickets), cases.map(([, tickets]) => tickets));
  assert.deepEqual(landings.filter(l => l.unticketed).map(l => l.subject), ['fix, see issue#5', 'plain']);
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
  await w.guard.apply(wi, { kind: 'decision', action: 'done', why: 'owner wrap' }, { step, round });
  await w.guard.recover();
  const result = await tools.call(owner, '/run/wrap', { wi });
  assert.equal(result.conclusion, 'Final conclusion');
  assert.deepEqual(reports, [{ wrap_report: result }]);
});

test('wrap by the butler marks the item wrapping before it writes follow-ups', async t => {
  const calls: string[] = [];
  const reports: Record<string, unknown>[] = [];
  const rows = new Map<string, { id: string; state: string; title: string; occurrences: number }>();
  let interrupt = true;
  const lane: import('@polyforge/contract').LaneHeader = { format: 1, summary: 'Project', lane: 'project', steps: [
    { id: 'build', run: 'session', brief: 'build.md' }, { id: 'sync', run: 'tool:sync' }, { id: 'merge', run: 'tool:merge' },
  ] };
  const w = world(t, lane, {
    wrapping: async wi => { calls.push(`wrapping ${wi}`); },
    async attrs(_, patch) {
      if (interrupt) { interrupt = false; throw new Error('interrupted'); }
      calls.push('attrs');
      reports.push(patch);
    },
    followups: {
      async searchMemories() { return '{"items":[]}'; },
      async followups() { return { followups: [...rows.values()] }; },
      async stepAddFollowup(_wi: string, input: { title: string }) {
        calls.push(`followup ${input.title}`);
        if (!rows.has(input.title)) rows.set(input.title, { id: 'f1', state: 'open', title: input.title, occurrences: 1 });
        return { followup: rows.get(input.title)! };
      },
    } as never,
  });
  await w.start();
  const { tools, wi, owner, worker } = w;
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'build' });
  await tools.call(worker, '/step/handoff', { status: 'done', body: 'session handoff' });
  save(w.dir, 'artifacts/wrap.md', 'butler conclusion');
  save(w.dir, 'artifacts/wrap/wrap.json', JSON.stringify({ followups: [{ title: 'remember' }] }));
  await assert.rejects(tools.call(owner, '/run/wrap', { wi }), /interrupted/);
  assert.deepEqual(calls.slice(0, 2), ['wrapping W1', 'followup remember']);
  const result = await tools.call(owner, '/run/wrap', { wi });
  assert.deepEqual(result, { summary: 'butler conclusion', followups: ['f1'], encode_checks: [], conclusion: 'butler conclusion' });
  assert.equal(rows.size, 1);
  assert.equal(reports.length, 1);
  await tools.call(owner, '/run/wrap', { wi });
  assert.equal(rows.size, 1);
  assert.deepEqual(reports, [reports[0], reports[0]]);
  assert.equal(calls.filter(call => call === 'wrapping W1').length, 3);
  assert.ok(calls.lastIndexOf('wrapping W1') < calls.lastIndexOf('attrs'));
});

test('wrap refuses while a step is running and keeps the closing session conclusion', async t => {
  const lane: import('@polyforge/contract').LaneHeader = { format: 1, summary: 'Project', lane: 'project', steps: [
    { id: 'finish', run: 'session', brief: 'step.md', owes: ['file:artifacts/wrap.md'] },
  ] };
  const w = world(t, lane, { attrs: async () => {} });
  await w.start();
  const { tools, wi, owner, worker } = w;
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'finish' });
  save(w.dir, 'artifacts/wrap.md', 'wrap file');
  await assert.rejects(tools.call(owner, '/run/wrap', { wi }), /while a step or tool is running/);
  await tools.call(worker, '/step/handoff', { status: 'done', body: 'closing session conclusion' });
  const result = await tools.call(owner, '/run/wrap', { wi });
  assert.equal(result.summary, 'wrap file');
  assert.equal(result.conclusion, 'closing session conclusion');
});

test('wrap refuses while a tool is running', async t => {
  const lane: import('@polyforge/contract').LaneHeader = { format: 1, summary: 'Project', lane: 'project', steps: [
    { id: 'merge', run: 'tool:merge' },
  ] };
  const w = world(t, lane, { attrs: async () => {} });
  await w.start();
  await w.guard.apply(w.wi, { kind: 'tool.started', tool: 'merge' });
  save(w.dir, 'artifacts/wrap.md', 'tool wrap');
  await assert.rejects(w.tools.call(w.owner, '/run/wrap', { wi: w.wi }), /while a step or tool is running/);
});

test('wrap refuses while a woken step is still live', async t => {
  const w = world(t, header, { attrs: async () => {} });
  await w.start();
  await w.guard.setWoken(w.wi, 'finish', { session: 'woken-session' });
  save(w.dir, 'artifacts/wrap.md', 'woken wrap');
  await assert.rejects(w.tools.call(w.owner, '/run/wrap', { wi: w.wi }), /while a step or tool is running/);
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

test('wrap marks every commit of a green batch on its origin before it registers the batch', async t => {
  const reports: Record<string, unknown>[] = [];
  const w = world(t, header, { attrs: async (_, patch) => { reports.push(patch); } });
  const { root, remote, base, options, tools, owner, wi } = w;
  const origins = ['r', 's'].map(name => join(root, `${name}.git`));
  for (const origin of origins) git(root, 'clone', '-q', '--bare', remote, origin);
  options.claim = async () => ({ project: 'p', lane: header.lane, settings: {},
    repos: ['r', 's'].map((name, i) => ({ name, source: origins[i], target: 'main', branch: 'task' })) });
  await w.start();
  const markers = () => origins.map(origin => git(origin, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/tags').split('\n').filter(Boolean));
  const wrap = (result: string, main: Record<string, string> = { r: base, s: base }) => {
    save(w.dir, 'artifacts/wrap/wrap.json', JSON.stringify({ integration_batch: { branch: 'main', result, main, closed_at: '2026-12-28T00:00:00Z' } }));
    return tools.call(owner, '/run/wrap', { wi });
  };
  save(w.dir, 'artifacts/wrap.md', 'batch summary');

  await assert.rejects(wrap('green'), /Forge unavailable/);
  options.forge = pullRequests({ async run(repo, _, args) { return git(repo.dir, ...args); }, async record() {}, now: () => Date.UTC(2026, 11, 28) });
  await assert.rejects(wrap('green', { r: base.slice(0, 12) }), /Invalid green batch commit: r/);
  assert.equal(reports.length, 0);

  for (const result of ['red', 'empty']) await wrap(result);
  assert.deepEqual(markers(), [[], []]);
  reports.length = 0;

  const refuse = join(origins[1], 'hooks/pre-receive');
  save(origins[1], 'hooks/pre-receive', '#!/bin/sh\nexit 1\n');
  chmodSync(refuse, 0o755);
  await assert.rejects(wrap('green'), /pre-receive hook declined/);
  assert.equal(reports.length, 0, 'a failed push registers nothing');
  rmSync(refuse);
  await wrap('green');
  await wrap('green');
  assert.deepEqual(markers(), [[`green/20261228-1 ${base}`], [`green/20261228-1 ${base}`]]);
  assert.equal((reports[0].integration_batch as { result: string }).result, 'green');
});
