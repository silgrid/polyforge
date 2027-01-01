import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { plan } from '@polyforge/execution';
import { commit, save, world } from './world.ts';

const header: import('@polyforge/contract').LaneHeader = { format: 1, summary: 'Stack checks', lane: 'custom', steps: [{ id: 'work', run: 'session', brief: 'step.md' }] };
for (const { stack, files, change, expected } of [
  { stack: 'go', files: { 'go.mod': 'module test', 'lib/x.go': 'package lib', 'cli/x.go': 'package cli\nimport "test/lib"' }, change: 'lib/x.go', expected: 'GOWORK=off go test -count=1 ./cli ./lib' },
  { stack: 'python', files: { 'src.py': 'x=0', 'test_src.py': 'from src import x' }, change: 'src.py', expected: 'pytest test_src.py' },
  { stack: 'python', files: { 'src.py': 'x=0' }, change: 'src.py', expected: 'pytest' },
  { stack: 'rust', files: { 'src/lib.rs': 'mod calc;', 'src/calc.rs': '#[test]\nfn calc() {}' }, change: 'src/calc.rs', expected: 'cargo test --lib -- calc::' },
  { stack: 'rust', files: { 'src/lib.rs': 'mod calc;' }, change: 'src/lib.rs', expected: 'cargo test' },
]) test(`${stack} narrowing or full fallback: ${expected}`, async t => {
  const w = world(t, header);
  save(w.remote, '.polyforge/verify-scope.conf', `stack=${stack}`);
  for (const [name, value] of Object.entries(files)) save(w.remote, name, value!);
  commit(w.remote);
  const { lane } = await w.start();
  save(w.repo, change, String(files[change as keyof typeof files]) + '\n'); commit(w.repo);
  const result = await plan(lane.repos, w.dir, {});
  assert.equal(result.commands.at(-1)?.argv.at(-1), expected);
});

test('the python default check reads every folder but a virtual environment', async t => {
  const w = world(t, header);
  save(w.remote, '.polyforge/verify-scope.conf', 'stack=python');
  for (const [file, body] of [['app.py', 'x = 1'], ['pkg/mod.py', 'x = 1'], ['.venv/lib/old.py', 'print "2"']]) save(w.remote, file!, body!);
  commit(w.remote);
  const { lane } = await w.start();
  const status = async () => {
    const [check] = (await plan(lane.repos, w.dir, { tier: 'fast' })).commands;
    return spawnSync('sh', ['-c', check!.argv[2]!.replace(/^python /, 'python3 ')], { cwd: check!.cwd }).status;
  };
  assert.equal(await status(), 0);
  save(w.repo, 'pkg/bad.py', 'x ='); commit(w.repo);
  assert.equal(await status(), 1);
});

test('Dockerfile emits plain commands, not a host run or a cached volume', async t => {
  const w = world(t, header);
  const { lane } = await w.start();
  save(w.repo, '.polyforge/Dockerfile.verify', 'FROM scratch');
  save(w.repo, '.polyforge/verify-scope.conf', 'stack=none\nfast_gate=echo check');
  commit(w.repo);
  const result = await plan(lane.repos, w.dir, { tier: 'fast' }, true, async () => undefined);
  assert.deepEqual(result.commands.map(c => c.argv.slice(0, 2)), [['docker', 'build'], ['docker', 'run']]);
});

test('audit surfaces are not removed by exclude, and an explicit audit off suppresses only audit', async t => {
  const w = world(t, header);
  const { lane } = await w.start();
  save(w.repo, '.polyforge/verify-scope.conf', 'stack=npm\nexclude=sub/*\nfast_gate=echo fast\nfull_command=echo full');
  save(w.repo, 'sub/package-lock.json', '{}'); save(w.repo, 'tools/audit-deps', ''); commit(w.repo);
  assert.match((await plan(lane.repos, w.dir, { tier: 'full' })).commands.at(-1)!.argv[2], /audit-deps --npm 'sub'/);
  assert.equal((await plan(lane.repos, w.dir, { tier: 'full' }, false)).commands.length, 2);
});

const manifest = JSON.stringify({ scripts: { lint: 'eslint .', test: 'node --test', e2e: 'node e2e/a.mjs' } });
const npm = ['npm ci', 'npm run lint', 'node_modules/.bin/tsc --noEmit', 'npm test', 'npm run e2e'];
const other = (pm: string) => [`${pm} install --frozen-lockfile`, `${pm} run lint`, `${pm} tsc --noEmit`, `${pm} test`, `${pm} run e2e`];
test("the lock file picks the package manager's commands", async t => {
  for (const [locks, expected] of [
    [[], npm],
    [['package-lock.json'], npm],
    [['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'], npm],
    [['pnpm-lock.yaml'], other('pnpm')],
    [['yarn.lock'], other('yarn')],
    [['pnpm-lock.yaml', 'yarn.lock'], other('pnpm')],
  ] as const) await t.test(locks.join(' + ') || 'no lock file', async t => {
    const w = world(t, header);
    for (const [file, body] of [['package.json', manifest], ['tsconfig.json', '{}'], ['e2e/a.mjs', '// carries: src/*'], ...locks.map(lock => [lock, ''])]) save(w.remote, file, body);
    commit(w.remote);
    const { lane } = await w.start();
    const planned = async (tier: 'light' | 'full') => (await plan(lane.repos, w.dir, { tier })).commands.filter(c => c.name !== 'audit');
    const full = await planned('full');
    assert.deepEqual(full.map(c => c.argv[2]), expected);
    assert.equal(full[0].phase, 'setup');
    assert.deepEqual(full.slice(1, 4).map(c => c.phase), ['fast', 'fast', 'fast']);
    save(w.repo, 'src/a.ts', ''); commit(w.repo);
    assert.deepEqual((await planned('light')).map(c => c.argv[2]), [...expected.slice(0, 4), 'node e2e/a.mjs']);
  });
});

test('a nested root without a lock file of its own keeps npm, whatever the top holds', async t => {
  const w = world(t, header);
  save(w.remote, 'pnpm-lock.yaml', '');
  save(w.remote, 'web/package.json', '{}');
  save(w.remote, 'web/.polyforge/verify-scope.conf', '# default checks');
  commit(w.remote);
  const { lane } = await w.start();
  save(w.repo, 'web/a.ts', ''); commit(w.repo);
  const { commands } = await plan(lane.repos, w.dir, { tier: 'light' });
  assert.deepEqual(commands.filter(c => c.cwd.endsWith('/web')).map(c => c.argv[2]), ['npm ci']);
});

test('a pnpm workspace change runs everything', async t => {
  const w = world(t, header);
  for (const [file, body] of [['package.json', manifest], ['pnpm-lock.yaml', ''], ['e2e/a.mjs', '// carries: src/*']]) save(w.remote, file, body);
  commit(w.remote);
  const { lane } = await w.start();
  save(w.repo, 'pnpm-workspace.yaml', 'packages: []'); commit(w.repo);
  const { commands, diagnostics } = await plan(lane.repos, w.dir, { tier: 'light' });
  assert.equal(commands.at(-1)?.argv[2], 'pnpm run e2e');
  assert.ok(diagnostics.includes('npm configuration changed'));
});

test('a repository without the audit script gets no audit', async t => {
  const w = world(t, header);
  save(w.remote, 'go.mod', 'module test');
  save(w.remote, 'web/package.json', '{}');
  save(w.remote, 'web/package-lock.json', '{}');
  save(w.remote, 'web/.polyforge/verify-scope.conf', '# default checks');
  commit(w.remote);
  const { lane } = await w.start();
  const audits = async () => (await plan(lane.repos, w.dir, { tier: 'full' })).commands.filter(c => c.name === 'audit').map(c => c.argv[2]);
  assert.deepEqual(await audits(), []);
  save(w.repo, 'tools/audit-deps', ''); commit(w.repo);
  assert.deepEqual(await audits(), ["sh tools/audit-deps --go --npm 'web'", "sh ../tools/audit-deps --npm '.' --ledger '../.polyforge/audit-exemptions.conf'"]);
});
