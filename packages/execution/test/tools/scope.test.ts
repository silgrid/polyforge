import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan, type Repo } from '@polyforge/execution';
import { planDeclarations } from '../../src/tools/scope.ts';
import { commit, save, world } from './world.ts';

test('check_capability is a known key and ignores an audit-prefixed name like other check keys', () => {
  const diagnostics: string[] = [];
  const { conf } = planDeclarations('check_capability=release|cap-a\ncheck_capability=audit|cap-a\n', diagnostics);
  assert.deepEqual(conf.all('check_capability'), ['release|cap-a']);
  assert.deepEqual(diagnostics, ["conf ignores check_capability for 'audit'"]);
});

test('没有程序读的检查配置键会提示', () => {
  const diagnostics: string[] = [];
  planDeclarations('env_umask=022\nenv_tool=node\nnot_runnable_rule=go|x|y\nbase_setup=make\nrunner=complete\nrerun=a|b\nfull_parallel=2\n', diagnostics);
  assert.deepEqual(diagnostics, ['not_runnable_rule', 'base_setup', 'runner', 'rerun', 'full_parallel'].map(key => `conf ignores unknown key ${key}`));
});

const header = { format: 1 as const, summary: 'planning', lane: 'work', steps: [{ id: 'work', run: 'session' as const, brief: 'work.md' }] };

test('a mapped imported suite keeps its transitive importers but the runner never selects itself', async t => {
  const w = world(t, header);
  save(w.remote, 'package.json', JSON.stringify({ scripts: { all: 'node ./e2e/all.mjs' } }));
  save(w.remote, '.polyforge/verify-scope.conf', `e2e_runner=npm run all --
e2e_map=app/*=e2e/one.mjs
e2e_map=lib/*=e2e/one.mjs
exclude=ignored.mjs
e2e_start_threshold=0
e2e_start_prefix=START=yes
smoke_suite=e2e/two.mjs
full_command=npm run all`);
  save(w.remote, 'e2e/all.mjs', '// carries: *');
  save(w.remote, 'e2e/ignored.mjs', '');
  save(w.remote, 'e2e/helper.mjs', '');
  save(w.remote, 'e2e/one.mjs', "// carries: old/*\nimport './helper.mjs'");
  save(w.remote, 'e2e/two.mjs', "// carries: app/*\nimport './one.mjs'");
  commit(w.remote);
  const run = await w.start();
  const check = async (change: string, tier: 'full' | 'light') => {
    const base = run.lane.repos[0].base;
    save(w.repo, change, 'changed');
    run.lane.repos[0].base = commit(w.repo);
    const repos: Repo[] = [{ ...run.lane.repos[0], base }];
    return plan(repos, w.dir, { tier });
  };
  const light = await check('e2e/helper.mjs', 'light');
  assert.equal(light.commands.at(-1)?.argv[2], 'npm run all -- e2e/one.mjs e2e/two.mjs');
  assert.ok(light.diagnostics.some(d => d.includes('e2e_start_threshold')));
  assert.equal((await check('lib/a.js', 'light')).commands.at(-1)?.argv[2], 'npm run all -- e2e/one.mjs');
  const full = await check('old/b.js', 'full');
  assert.deepEqual(full.uncovered.r, ['old/b.js']);
  assert.equal(full.commands.at(-1)?.argv[2], 'npm run all -- e2e/two.mjs');
});

for (const pm of ['pnpm', 'yarn']) test(`the file ${pm} run starts is the runner, not a suite`, async t => {
  const w = world(t, header);
  save(w.remote, 'package.json', JSON.stringify({ scripts: { e2e: 'node ./e2e/all.mjs' } }));
  save(w.remote, '.polyforge/verify-scope.conf', `e2e_runner=${pm} run e2e --`);
  save(w.remote, 'e2e/all.mjs', '// carries: *');
  save(w.remote, 'e2e/one.mjs', '// carries: app/*');
  commit(w.remote);
  const { lane } = await w.start();
  save(w.repo, 'app/a.js', ''); commit(w.repo);
  assert.equal((await plan(lane.repos, w.dir, { tier: 'light' })).commands.at(-1)?.argv[2], `${pm} run e2e -- e2e/one.mjs`);
});

test('nested audits always use the top helper, stable surfaces, and the first tightening level', async t => {
  const w = world(t, header);
  save(w.remote, 'tools/audit-deps', 'exit 1');
  save(w.remote, 'sub/app/.polyforge/verify-scope.conf', `stack=npm
check=audit|full|echo skip
check_timeout=audit|45s
full_command=echo verify
audit_prod_level=high
audit_prod_level=moderate
audit_prod_level=low`);
  save(w.remote, 'sub/app/package-lock.json', '{}');
  save(w.remote, 'sub/app/demo/package-lock.json', '{}');
  commit(w.remote);
  const run = await w.start();
  save(w.repo, 'sub/app/src/a', 'value'); commit(w.repo);
  const report = await plan(run.lane.repos, w.dir, {tier: 'full'});
  const audits = report.commands.filter(c => c.name === 'audit');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].timeout, undefined);
  assert.equal(audits[0].argv[2], "sh ../../tools/audit-deps --npm '.' --npm 'demo' --npm-prod-level moderate --ledger '../../.polyforge/audit-exemptions.conf'");
});

test('a declared harness carries fixture changes and a missing module forces full', async t => {
  const w = world(t, header);
  save(w.remote, 'go.mod', 'module example.org/app');
  save(w.remote, '.polyforge/verify-scope.conf', 'go_harness=test/check.sh');
  save(w.remote, 'lib/data.go', 'package lib');
  save(w.remote, 'test/data_test.go', '// carries: test/testdata/*\npackage test\nfunc TestData(t *testing.T) {}');
  commit(w.remote);
  const run = await w.start();
  save(w.repo, 'lib/testdata/row.json', '{}');
  save(w.repo, 'test/testdata/row.json', '{}'); commit(w.repo);
  const before = await plan(run.lane.repos, w.dir, { tier:'light' });
  assert.ok(before.commands.some(c => c.argv[2].includes('TestData')));
  assert.ok(before.commands.some(c => c.argv[2].endsWith(' ./lib')));
  save(w.repo, 'pkg/a_test.go', 'package pkg\nimport (\n _ "example.org/app/no-such-package"\n)'); commit(w.repo);
  const after = await plan(run.lane.repos, w.dir, { tier:'light' });
  assert.ok(after.commands.some(c => c.phase === 'full'));
  assert.ok(after.diagnostics.some(d => d.includes('example.org/app/no-such-package')));
});

test('a selected full tail retains independent gates, then the audit, without the light prefix', async t => {
  const w = world(t, header);
  save(w.remote, 'package.json', '{"scripts":{"accept":"node e2e/runner.mjs"}}');
  save(w.remote, 'package-lock.json', '{}');
  save(w.remote, 'tools/audit-deps', '');
  save(w.remote, 'e2e/runner.mjs', '// carries: *');
  save(w.remote, 'e2e/a.mjs', '// carries: src/*');
  save(w.remote, 'e2e/b.mjs', '// carries: *');
  save(w.remote, '.polyforge/verify-scope.conf', `stack=npm
fast_gate=echo FAST
full_command=echo independent
check=accept|full|npm run accept
check_timeout=accept|5m
e2e_runner=npm run accept --
e2e_start_threshold=1
e2e_start_prefix=MODE=light
smoke_suite=e2e/a.mjs
forced_full=build.js`);
  commit(w.remote);
  const run = await w.start();
  save(w.repo, 'src/app.js', 'app'); commit(w.repo);
  const report = await plan(run.lane.repos, w.dir, {tier: 'full'});
  assert.deepEqual(report.commands.map(c => c.argv[2]), ['echo FAST', 'echo independent', 'npm run accept -- e2e/a.mjs e2e/b.mjs', "sh tools/audit-deps --npm '.'"]);
  assert.equal(report.commands[2].timeout, '5m');
  save(w.repo, 'scripts/build.js', 'build'); commit(w.repo);
  const forced = await plan(run.lane.repos, w.dir, {tier: 'full'});
  assert.equal(forced.commands[2].argv[2], 'npm run accept');
});
