import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world, save, commit } from './world.ts';
import { plan, type Repo } from '@polyforge/execution';

const header: import('@polyforge/contract').LaneHeader = { format: 1, summary: 'Plan', lane: 'small', steps: [{ id: 'work', run: 'session', brief: 'step.md', owes: ['evidence:plan-light'] }] };
const conf = `stack=npm
fast_gate=echo fast
full_command=echo all
heavy=full-1
check=unit|fast|echo unit
check_timeout=unit|5m
scoped_command=src/*|echo scoped | tee result
release_check=release|src/*,lib/*|echo release
forced_full=src/*
`;
for (const [tier, file, expected] of [
  ['fast', 'src/a.ts', ['echo fast', 'echo unit']],
  ['light', 'src/a.ts', ['echo fast', 'echo unit', 'node e2e/check.mjs', 'echo scoped | tee result', 'echo release']],
  ['light', 'docs/note.md', ['echo fast', 'echo unit']],
  ['light', 'package.json', ['echo fast', 'echo unit', 'echo all']],
  ['full', 'src/a.ts', ['echo fast', 'echo unit', 'echo all']],
] as const) test(`${tier} declaration for ${file}`, async t => {
  const w = world(t, header);
  save(w.remote, '.polyforge/verify-scope.conf', conf);
  save(w.remote, 'e2e/check.mjs', '// carries: src/*\n');
  save(w.remote, 'package.json', '{}'); commit(w.remote);
  const run = await w.start();
  save(w.repo, file, '{"name":"change"}'); commit(w.repo);
  const out = await plan(run.lane.repos, w.dir, { tier });
  assert.deepEqual(out.commands.map(c => c.argv[2]), expected);
  assert.equal(out.commands[1].timeout, '5m');
  if (expected.at(-1) === 'echo all') assert.equal(out.commands.at(-1)?.heavy, true);
});

test('malformed carries closes light to full, strict check explains why', async t => {
  const w = world(t, header);
  const run = await w.start();
  save(w.repo, '.polyforge/verify-scope.conf', conf);
  save(w.repo, 'e2e/check.mjs', '// carries:\n'); commit(w.repo);
  const report = await plan(run.lane.repos, w.dir, { tier: 'light' });
  assert.equal(report.commands.at(-1)?.name, 'full-1');
  await assert.rejects(() => plan(run.lane.repos, w.dir, { checkCarries: true }), /carries/);
});

test('change analysis only adds existing tests up to the cap', async t => {
  const w = world(t, header);
  const { lane } = await w.start();
  const test = { repo: 'r', file: 'one', argv: ['echo', 'one'], marker: 'first', why: 'changed' };
  const analysis = (tests: unknown[]) => save(w.dir, 'artifacts/build/change-analysis.json', JSON.stringify({ tests, supplement_limit: 1 }));
  analysis([test]);
  assert.deepEqual((await plan(lane.repos, w.dir, {})).commands.at(-1)?.argv, test.argv);
  analysis([test, test]);
  await assert.rejects(() => plan(lane.repos, w.dir, {}), /limit/);
  analysis([{ ...test, file: 'absent' }]);
  await assert.rejects(() => plan(lane.repos, w.dir, {}), /absent/);
  await assert.rejects(() => plan([] as Repo[], w.dir, { repo: 'absent' }), /repository/);
});

test('a matching label does not discharge another command or a changed plan', async t => {
  const w = world(t, header);
  const { tools, wi, owner, worker } = w;
  await w.start();
  save(w.repo, '.polyforge/verify-scope.conf', 'stack=none\nfast_gate=true\nfull_command=false\n'); commit(w.repo);
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'work' });
  const result = await tools.call(worker, '/step/plan', { tier: 'light' });
  const status = async () => (await tools.call(owner, '/run/check', { wi, step: 'work' }))[0].status;
  for (const c of result.commands) {
    assert.equal(await status(), 'missing');
    const row = await tools.call(worker, '/step/run', { phase: 'begin', label: 'plan-light', repo: 'r', argv: c.argv });
    await tools.call(worker, '/step/run', { phase: 'end', id: row.id, exit: 1 });
  }
  assert.equal(await status(), 'ok');
  save(w.repo, '.polyforge/verify-scope.conf', 'stack=none\nfull_command=other\n'); commit(w.repo);
  assert.equal(await status(), 'stale');
});
