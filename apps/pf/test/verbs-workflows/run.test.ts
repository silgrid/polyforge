// carries: apps/pf/src/verbs/workflows/*, apps/pf/src/kernel/command.ts, apps/pf/src/transport/index.ts, packages/execution/src/call-context.ts
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { WorkflowRun } from '@polyforge/contract';
import { pf, startBench } from './bench.ts';

const session = '6a1f0a52-3c1f-4c44-9f0e-0d7f1b5b2a11';
const run: WorkflowRun = { id: 'run_3', workflow: 'note', title: 'note', state: 'running', step: 'write', round: 1, at: '2026-12-30T10:00:00.000Z', dir: '/ws/capsules/run_3', workspace: '/ws' };

async function bench(t: TestContext) {
  const b = await startBench();
  t.after(() => b.close());
  return b;
}

test('start sends what the workflow is given and says who hears the end', async t => {
  const b = await bench(t);
  b.answers['GET /workflow/status'] = { runs: [] };
  b.answers['POST /workflow/start'] = { ...run, opener: session };
  const inside = { env: { PF_STATION_SESSION: session }, cwd: b.dir };
  const said = await pf(b, ['workflow', 'start', 'note', '--text', '写给新人看', '--project', 'team/docs', '--param', 'topic=a=b', '--param', 'size='], inside);
  assert.deepEqual([said.code, said.stderr], [0, '']);
  assert.match(said.stdout, /^run_3（note）开跑了。\n目录：\/ws\/capsules\/run_3\n做完了它会来信叫醒这个会话/);
  assert.deepEqual(b.calls[1]!.body, { name: 'note', cwd: b.dir, params: { topic: 'a=b', size: '' }, project: 'team/docs', text: '写给新人看' });
  assert.equal(b.calls[1]!.headers['x-pf-station-session'], session);
  assert.equal(b.calls[1]!.headers['x-pf-profile'], undefined);

  b.answers['POST /workflow/start'] = run;
  assert.deepEqual(JSON.parse((await pf(b, ['--json', 'workflow', 'start', 'note'], inside)).stdout), run);
  for (const [args, why] of [[['start'], /expected one workflow/], [['start', 'note', '--param', 'topic'], /expected NAME=VALUE/], [['stop'], /expected one run/], [['continue'], /expected one run/]] as const) {
    const refused = await pf(b, ['workflow', ...args]);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, why);
  }
});

test('status, stop and continue say where a run stands and how to answer it', async t => {
  const b = await bench(t);
  const waiting: WorkflowRun = { ...run, state: 'waiting', why: '定不了', question: '读者是谁' };
  b.answers['GET /workflow/status'] = { runs: [run, { ...run, id: 'run_4', state: 'done' }] };
  b.answers['GET /workflow/status?id=run_3'] = waiting;
  b.answers['POST /workflow/stop'] = { ...run, state: 'stopped' };
  b.answers['POST /workflow/continue'] = waiting;
  const all = await pf(b, ['workflow', 'status']);
  assert.match(all.stdout, /run_3 +note +在跑 +write[\s\S]*run_4 +note +做完了/);
  const one = await pf(b, ['workflow', 'status', 'run_3']);
  assert.equal(one.stdout, 'run_3（note）在等答复\n目录：/ws/capsules/run_3\n原因：定不了\n它在等答复：\n读者是谁\n带着答复接着跑：pf workflow continue run_3 --text "…"\n');
  assert.match((await pf(b, ['workflow', 'stop', 'run_3'])).stdout, /run_3 停住了/);
  assert.equal((await pf(b, ['workflow', 'continue', 'run_3', '--text', '写短一点'])).stdout, one.stdout);
  assert.deepEqual(b.calls.slice(2).map(({ at, body }) => [at, body]), [['POST /workflow/stop', { id: 'run_3' }], ['POST /workflow/continue', { id: 'run_3', text: '写短一点' }]]);
});

test('a run is spoken to without choosing an AIHub, by its number or from its own sessions', async t => {
  const b = await bench(t);
  b.answers['POST /run/show'] = { wi: 'run_3' };
  const shown = await pf(b, ['run', 'show', 'run_3']);
  assert.equal(shown.code, 0, shown.stderr);
  const own = await pf(b, ['run', 'show', 'run_3'], { env: { PF_ACTOR: 'butler', PF_BUTLER_TOKEN: 'token', PF_BUTLER_PROJECT: 'runs', PF_BUTLER_WI: 'run_3' } });
  assert.equal(own.code, 0, own.stderr);
  assert.deepEqual(b.calls.map(({ headers }) => headers['x-pf-profile']), [undefined, undefined]);
  assert.equal(b.calls[1]!.headers.authorization, 'Bearer token');
});

test('the old name of the verb reads and checks workflows as before', async t => {
  const b = await bench(t);
  for (const name of ['workflow', 'workflows']) {
    assert.equal(JSON.parse((await pf(b, [name, 'list'])).stdout).custom_dir, b.custom);
    assert.match((await pf(b, ['help', name])).stdout, /^usage: pf workflow start/);
  }
});
