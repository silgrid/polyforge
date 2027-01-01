import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { world, save, commit } from './world.ts';
import { plan, type Repo } from '@polyforge/execution';

const header: import('@polyforge/contract').LaneHeader = { format: 1, summary: 'Plan', lane: 'small', steps: [{ id: 'work', run: 'session', brief: 'step.md', owes: ['evidence:plan-light'] }] };
const direct = async () => undefined;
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

test('the example of the checks format article plans its three pnpm checks', async t => {
  const article = readFileSync(new URL('../../../../skills/polyforge/verbs/checks-format.md', import.meta.url), 'utf8');
  const example = /^```\n(# 和 CI 一致[\s\S]*?)^```$/m.exec(article)?.[1];
  assert.ok(example);
  const w = world(t, header);
  save(w.remote, '.polyforge/verify-scope.conf', example);
  save(w.remote, 'package.json', '{}'); commit(w.remote);
  const run = await w.start();
  save(w.repo, 'src/a.ts', '{}'); commit(w.repo);
  const out = await plan(run.lane.repos, w.dir, { tier: 'fast' });
  assert.deepEqual(out.commands.map(c => c.argv[2]), [
    'pnpm install --frozen-lockfile',
    'pnpm run typecheck',
    'pnpm run build',
  ]);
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

test('change analysis only adds existing tests up to the cap, and allows ordinary commands without file or marker', async t => {
  const w = world(t, header);
  const { lane } = await w.start();
  const test = { repo: 'r', file: 'one', argv: ['echo', 'one'], marker: 'first', why: 'changed' };
  const plain = { repo: 'r', argv: ['echo', 'acceptance'], why: 'acceptance command' };
  const analysis = (tests: unknown[], limit = 1) =>
    save(w.dir, 'artifacts/build/change-analysis.json', JSON.stringify({ tests, supplement_limit: limit }));
  analysis([test]);
  assert.deepEqual((await plan(lane.repos, w.dir, {})).commands.at(-1)?.argv, test.argv);
  analysis([plain]);
  assert.deepEqual((await plan(lane.repos, w.dir, {})).commands.at(-1)?.argv, plain.argv);
  analysis([{ repo: 'r', file: 'one', argv: ['echo', 'file-only'], why: 'file exists' }]);
  assert.deepEqual((await plan(lane.repos, w.dir, {})).commands.at(-1)?.argv, ['echo', 'file-only']);
  save(w.repo, 'subdir/item.txt', 'x\n');
  analysis([{ repo: 'r', file: 'subdir', argv: ['echo', 'dir-not-file'], why: 'directory should fail' }]);
  await assert.rejects(() => plan(lane.repos, w.dir, {}), /Missing test file/);
  analysis([{ repo: 'r', marker: 'first', argv: ['echo', 'marker-only'], why: 'bad' }]);
  await assert.rejects(() => plan(lane.repos, w.dir, {}), /Invalid supplement/);
  analysis([plain, plain]);
  await assert.rejects(() => plan(lane.repos, w.dir, {}), /limit/);
  analysis([{ ...test, file: 'absent' }]);
  await assert.rejects(() => plan(lane.repos, w.dir, {}), /absent/);
  analysis([{ ...test, marker: 'absent-marker' }]);
  await assert.rejects(() => plan(lane.repos, w.dir, {}), /Missing test marker/);
  await assert.rejects(() => plan([] as Repo[], w.dir, { repo: 'absent' }), /repository/);
});

test('release checks run on the host while container commands keep the image', async t => {
  const w = world(t, header);
  save(w.remote, '.polyforge/verify-scope.conf', `stack=npm
fast_gate=echo fast
full_command=echo all
release_check=release|src/*|echo release`);
  save(w.remote, '.polyforge/Dockerfile.verify', 'FROM scratch');
  save(w.remote, 'package.json', '{}'); commit(w.remote);
  const run = await w.start();
  save(w.repo, 'src/a.ts', '{}'); commit(w.repo);
  const out = await plan(run.lane.repos, w.dir, { tier: 'light' }, true, direct);
  assert.equal(out.commands[0].name, 'build');
  const fast = out.commands.find(c => c.name === 'fast-1')!;
  assert.equal(fast.argv[0], 'docker');
  const release = out.commands.find(c => c.name === 'release')!;
  assert.deepEqual(release.argv, ['sh', '-c', 'echo release']);
});

test('a host= declaration keeps the named command in the checkout while others use the image', async t => {
  const w = world(t, header);
  save(w.remote, '.gitignore', 'node_modules/\n');
  save(w.remote, '.polyforge/verify-scope.conf', `stack=npm
fast_gate=echo fast
full_command=echo host
full_command=echo container
host=full-1
`);
  save(w.remote, '.polyforge/Dockerfile.verify', 'FROM scratch');
  save(w.remote, 'package.json', '{}'); commit(w.remote);
  const run = await w.start();
  save(w.repo, 'node_modules/marker', 'installed');
  save(w.repo, 'src/a.ts', '{}'); commit(w.repo);
  const out = await plan(run.lane.repos, w.dir, { tier: 'full' }, true, direct);
  assert.equal(out.commands[0].name, 'build');
  assert.equal(out.commands.find(c => c.name === 'fast-1')?.argv[0], 'docker');
  assert.deepEqual(out.commands.find(c => c.name === 'full-1')?.argv, ['sh', '-c', 'echo host']);
  assert.equal(out.commands.find(c => c.name === 'full-2')?.argv[0], 'docker');
});

async function mounted(t: import('node:test').TestContext, mounts: (repo: string) => { Source: string; Destination: string }[] | undefined, link = false) {
  const w = world(t, header);
  save(w.remote, '.polyforge/verify-scope.conf', 'stack=none\nfast_gate=echo check\nfull_command=echo host\nhost=full-1\n');
  save(w.remote, '.polyforge/Dockerfile.verify', 'FROM scratch'); commit(w.remote);
  const run = await w.start();
  save(w.repo, 'src/a.ts', '{}'); commit(w.repo);
  const repos = run.lane.repos as Repo[];
  if (link) symlinkSync(w.repo, join(w.dir, 'link'));
  const dir = link ? join(w.dir, 'link') : repos[0].dir;
  const { commands } = await plan([{ ...repos[0], dir }], w.dir, { tier: 'full' }, true, async () => mounts(realpathSync(w.repo)));
  return { dir, commands, volume: commands.find(c => c.name === 'fast-1')!.argv[4] };
}

test('a host outside a container mounts the checkout at its own path', async t => {
  const { dir, volume } = await mounted(t, () => undefined);
  assert.equal(volume, `${dir}:/repo`);
});

test('a host in a container mounts the checkout at the path the Docker machine has it', async t => {
  const { volume } = await mounted(t, repo => [
    { Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' }, { Source: '/data/work', Destination: dirname(repo) }]);
  assert.match(volume, /^\/data\/work\/[^/]+:\/repo$/);
});

test('the longest mount that holds the checkout wins, whatever its place in the list', async t => {
  const { volume } = await mounted(t, repo => [{ Source: '/data/root', Destination: '/' },
    { Source: '/data/near', Destination: repo }, { Source: '/data/far', Destination: dirname(repo) }]);
  assert.equal(volume, '/data/near:/repo');
});

test('a mount whose path only begins like the checkout does not hold it', async t => {
  let inside = '';
  const { volume } = await mounted(t, repo => {
    inside = repo;
    return [{ Source: '/data/root', Destination: '/' }, { Source: '/data/sibling', Destination: dirname(repo).slice(0, -1) }];
  });
  assert.equal(volume, `/data/root${inside}:/repo`);
});

test('a checkout reached through a link is mounted where the link leads', async t => {
  const { volume } = await mounted(t, repo => [{ Source: '/data/near', Destination: repo }], true);
  assert.equal(volume, '/data/near:/repo');
});

for (const [name, mounts, reason] of [
  ['no mount holds the checkout', () => [{ Source: '/data/home', Destination: '/no-such-home' }], /no path on the Docker machine/],
  ['the mount that holds the checkout has no path of its own', (repo: string) => [{ Source: '/data', Destination: '/' }, { Source: '', Destination: repo }], /no path on the Docker machine/],
  ['the container cannot be inspected', () => { throw new Error('No such container: here'); }, /No such container: here/],
] as const) test(`a container check fails with its reason, never on an empty directory, when ${name}`, async t => {
  const { commands } = await mounted(t, mounts as Parameters<typeof mounted>[1]);
  assert.deepEqual(commands.map(c => c.name), ['fast-1', 'full-1']);
  const [check, host] = commands.map(c => spawnSync(c.argv[0], c.argv.slice(1), { cwd: c.cwd, encoding: 'utf8' }));
  assert.equal(check.status, 1);
  assert.match(check.stderr, reason);
  assert.equal(host.stdout, 'host\n');
});

test('a plan with only host checks adds no image build', async t => {
  for (const [tier, name, conf] of [
    ['full', 'full-1', 'stack=none\nfull_command=echo full-1\nhost=full-1\n'],
    ['light', 'release', 'stack=npm\nrelease_check=release|src/*|echo release'],
  ] as const) {
    const w = world(t, header);
    save(w.remote, '.gitignore', 'node_modules/\n');
    save(w.remote, '.polyforge/verify-scope.conf', conf);
    save(w.remote, '.polyforge/Dockerfile.verify', 'FROM scratch');
    save(w.remote, 'package.json', '{}'); commit(w.remote);
    const run = await w.start();
    save(w.repo, 'node_modules/marker', 'installed');
    save(w.repo, 'src/a.ts', '{}'); commit(w.repo);
    const out = await plan(run.lane.repos, w.dir, { tier });
    assert.deepEqual(out.commands.map(c => [c.name, c.argv]), [[name, ['sh', '-c', `echo ${name}`]]]);
  }
});

test('missing capabilities defer a release check instead of planning it', async t => {
  const w = world(t, header);
  save(w.remote, '.polyforge/verify-scope.conf', `stack=npm
full_command=echo all
release_check=release|src/*|echo release
release_check=other|other/*|echo other
check_capability=release|cap-a,cap-b
check_capability=other|cap-marker`);
  save(w.remote, '.polyforge/capabilities.json', JSON.stringify({ format: 'pf-capabilities/1', capabilities: [
    { id: 'cap-a', label: 'a', check: 'true' }, { id: 'cap-b', label: 'b', check: 'false' },
    { id: 'cap-marker', label: 'marker', check: 'touch unprobed-capability' },
  ] }));
  save(w.remote, 'package.json', '{}'); commit(w.remote);
  const run = await w.start();
  save(w.repo, 'src/a.ts', '{}'); commit(w.repo);
  const out = await plan(run.lane.repos, w.dir, { tier: 'light' });
  assert.deepEqual(out.deferred, [{ name: 'release', repo: 'r', missing: ['cap-b'] }]);
  assert.ok(!out.commands.some(c => c.name === 'release'));
  assert.equal(existsSync(`${w.repo}/unprobed-capability`), false);
  save(w.repo, '.polyforge/capabilities.json', JSON.stringify({ format: 'pf-capabilities/1', capabilities: [
    { id: 'cap-a', label: 'a', check: 'true' }, { id: 'cap-b', label: 'b', check: 'true' },
    { id: 'cap-marker', label: 'marker', check: 'touch unprobed-capability' },
  ] }));
  commit(w.repo);
  const present = await plan(run.lane.repos, w.dir, { tier: 'light' });
  assert.deepEqual(present.deferred, []);
  assert.ok(present.commands.some(c => c.name === 'release'));
  const full = await plan(run.lane.repos, w.dir, { tier: 'full' });
  assert.deepEqual(full.deferred, []);
  assert.ok(!full.commands.some(c => c.name === 'release'));
});

test('invalid check_capability declarations fail the plan closed', async t => {
  const w = world(t, header);
  const base = `stack=npm
full_command=echo all
check=unit|fast|echo unit
release_check=release|src/*|echo release`;
  save(w.remote, 'package.json', '{}'); commit(w.remote);
  const run = await w.start();
  save(w.repo, 'src/a.ts', '{}');
  const caps = (check = 'true') => JSON.stringify({ format: 'pf-capabilities/1', capabilities: [{ id: 'cap-a', label: 'a', check }] });
  const fails = async (body: string, capsText?: string) => {
    save(w.repo, '.polyforge/verify-scope.conf', body);
    if (capsText === undefined) rmSync(`${w.repo}/.polyforge/capabilities.json`, { force: true });
    else save(w.repo, '.polyforge/capabilities.json', capsText);
    commit(w.repo);
    const out = await plan(run.lane.repos, w.dir, { tier: 'light' });
    assert.ok(out.diagnostics.includes('invalid declaration: check_capability'), `${body}: ${out.diagnostics}`);
    assert.ok(out.commands.some(c => c.argv[2] === 'echo all'));
    assert.deepEqual(out.deferred, []);
    assert.ok(!out.commands.some(c => c.name === 'release'));
  };
  await fails(`${base}\ncheck_capability=unit|cap-a`, caps());
  await fails(`${base}\ncheck_capability=release|nope`, caps());
  await fails(`${base}\ncheck_capability=release|cap-a\ncheck_capability=release|cap-a`, caps());
  await fails(`${base}\ncheck_capability=release|cap-a`, '{');
  await fails(`${base}\ncheck_capability=release|cap-a`);
});

test('a plan with only deferred checks owes no plan-light evidence', async t => {
  const w = world(t, header);
  const { tools, wi, owner, worker } = w;
  save(w.remote, '.gitignore', 'node_modules/\n');
  save(w.remote, '.polyforge/verify-scope.conf', `stack=npm
release_check=release|src/*|echo release
check_capability=release|cap-a`);
  save(w.remote, 'package.json', '{}');
  save(w.remote, '.polyforge/capabilities.json', JSON.stringify({ format: 'pf-capabilities/1', capabilities: [
    { id: 'cap-a', label: 'a', check: 'false' },
  ] }));
  commit(w.remote);
  await w.start();
  save(w.repo, 'node_modules/marker', 'installed');
  save(w.repo, 'src/a.ts', '{}'); commit(w.repo);
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'work' });
  const result = await tools.call(worker, '/step/plan', { tier: 'light' });
  assert.deepEqual(result.commands, []);
  assert.deepEqual(result.deferred, [{ name: 'release', repo: 'r', missing: ['cap-a'] }]);
  const status = async () => (await tools.call(owner, '/run/check', { wi, step: 'work' }))[0].status;
  assert.equal(await status(), 'ok');
  save(w.repo, '.polyforge/capabilities.json', JSON.stringify({ format: 'pf-capabilities/1', capabilities: [
    { id: 'cap-a', label: 'a', check: 'true' },
  ] }));
  commit(w.repo);
  assert.equal(await status(), 'missing');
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

test('a woken step plan uses its own audit setting instead of the current step model', async t => {
  const two: import('@polyforge/contract').LaneHeader = { format: 1, summary: 'Plan', lane: 'small', steps: [
    { id: 'work', run: 'session', brief: 'work.md' },
    { id: 'wrap', run: 'session', brief: 'wrap.md' },
  ] };
  const w = world(t, two);
  save(w.remote, '.polyforge/verify-scope.conf', 'stack=npm\nfull_command=echo all\n');
  save(w.remote, 'package.json', '{}');
  save(w.remote, 'package-lock.json', '{}');
  save(w.remote, 'tools/audit-deps', '');
  commit(w.remote);
  (w.settings as { step: Record<string, unknown> }).step = {
    work: { params: { audit: 'off' } }, wrap: { params: { audit: 'on' } },
  };
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  await w.guard.setWoken(w.wi, 'wrap', { session: 'w0' });
  const current = await w.tools.call(w.worker, '/step/plan', { tier: 'full' });
  assert.equal(current.commands.some(c => c.name === 'audit'), false);
  const woken = await w.tools.call({ kind: 'step', session: 'w0', wi: w.wi }, '/step/plan', { tier: 'full' });
  assert.equal(woken.commands.some(c => c.name === 'audit'), true);
});

test('a workflow-reference doc change carries the reference test in the light plan', async t => {
  const w = world(t, header);
  const shipped = readFileSync(resolve(import.meta.dirname, '../../../../.polyforge/verify-scope.conf'), 'utf8');
  save(w.remote, '.polyforge/verify-scope.conf', shipped);
  save(w.remote, '.polyforge/capabilities.json', readFileSync(resolve(import.meta.dirname, '../../../../.polyforge/capabilities.json'), 'utf8'));
  save(w.remote, 'go.mod', 'module fixture.test/ref\ngo 1.21\n');
  save(w.remote, 'docs/reference/workflow-contract.md', '# reference\n');
  commit(w.remote);
  const run = await w.start();
  save(w.repo, 'docs/reference/workflow-contract.md', '# reference changed\n');
  commit(w.repo);
  const out = await plan(run.lane.repos, w.dir, { tier: 'light' });
  assert.ok(out.commands.some(c => c.argv[2] === 'node --conditions=source --import=./tools/unit-env.mjs --test packages/workflow/test/reference.test.ts apps/station/test/engine/step-env.test.ts packages/execution/test/trial/builtin.test.ts'), JSON.stringify(out.commands));
});

test('a leftover micro_path key is only diagnosed as ignored and does not force the full plan', async t => {
  const w = world(t, header);
  save(w.remote, 'package.json', '{}');
  save(w.remote, '.polyforge/verify-scope.conf', 'stack=npm\nfast_gate=echo fast\nfull_command=echo all\nmicro_path=docs/*\n');
  commit(w.remote);
  const run = await w.start();
  save(w.repo, 'docs/a.md', 'changed\n');
  commit(w.repo);
  const out = await plan(run.lane.repos, w.dir, { tier: 'light' });
  assert.ok(out.diagnostics.includes('conf ignores unknown key micro_path'), JSON.stringify(out.diagnostics));
  assert.ok(!out.commands.some(c => c.argv[2] === 'echo all'), JSON.stringify(out.commands));
});

test('an exclusive= declaration marks the named command and no other', async t => {
  const w = world(t, header);
  save(w.remote, '.polyforge/verify-scope.conf', `stack=none
fast_gate=echo fast
full_command=echo gate
exclusive=full-1
`);
  commit(w.remote);
  const run = await w.start();
  const out = await plan(run.lane.repos, w.dir, { tier: 'full' });
  assert.deepEqual(out.diagnostics.filter(line => /exclusive/.test(line)), []);
  assert.deepEqual(out.commands.map(c => [c.name, c.exclusive]), [['fast-1', undefined], ['full-1', true]]);
});

test('this repository runs its whole gate alone', async t => {
  const w = world(t, header);
  save(w.remote, '.polyforge/verify-scope.conf', readFileSync(resolve(import.meta.dirname, '../../../../.polyforge/verify-scope.conf'), 'utf8'));
  save(w.remote, 'go.mod', 'module example.invalid/r\n');
  commit(w.remote);
  const run = await w.start();
  const out = await plan(run.lane.repos, w.dir, { tier: 'full' }, false);
  assert.deepEqual(out.commands.filter(c => c.exclusive).map(c => c.argv), [['sh', '-c', 'bash tools/gate/run.sh']]);
});

test('a repository with two manifests and no check configuration fails run check with the reason', async t => {
  const w = world(t, header);
  save(w.remote, 'go.mod', 'module example.invalid/r\n');
  save(w.remote, 'package.json', '{}');
  commit(w.remote);
  const run = await w.start();
  save(w.repo, 'src/a.ts', 'export const a = 1;\n');
  commit(w.repo);
  const out = await plan(run.lane.repos, w.dir, { tier: 'light' });
  assert.deepEqual(out.commands, []);
  assert.deepEqual(out.unconfigured, ['r']);
  assert.deepEqual(await w.tools.call(w.owner, '/run/check', { wi: w.wi, step: 'work' }), [
    { owe: 'evidence:plan-light', status: 'missing', why: '这个仓库没有检查配置' },
  ]);
});

test('a configured repository whose doc-only change needs no checks stays configured', async t => {
  const w = world(t, header);
  save(w.remote, '.gitignore', 'node_modules/\n');
  save(w.remote, 'go.mod', 'module example.invalid/r\n');
  save(w.remote, 'package.json', '{}');
  save(w.remote, '.polyforge/verify-scope.conf', 'stack=npm\nscoped_command=src/*|echo test\n');
  commit(w.remote);
  const run = await w.start();
  save(w.repo, 'node_modules/marker', 'installed');
  save(w.repo, 'docs/readme.md', '# docs\n');
  commit(w.repo);
  const out = await plan(run.lane.repos, w.dir, { tier: 'light' });
  assert.deepEqual(out.commands, []);
  assert.deepEqual(out.unconfigured, []);
  assert.deepEqual(await w.tools.call(w.owner, '/run/check', { wi: w.wi, step: 'work' }), [
    { owe: 'evidence:plan-light', status: 'ok' },
  ]);
});

test('a stack=none repository declaring full_command is configured on fast tier, and supplement tests satisfy unconfigured repos', async t => {
  const fastLane: import('@polyforge/contract').LaneHeader = {
    format: 1, summary: 'Plan', lane: 'small',
    steps: [{ id: 'work', run: 'session', brief: 'step.md', owes: ['evidence:plan-fast'] }],
  };
  const w = world(t, fastLane);
  save(w.remote, '.polyforge/verify-scope.conf', 'stack=none\nfull_command=echo all\n');
  commit(w.remote);
  const run = await w.start();
  save(w.repo, 'src/a.txt', 'change\n');
  commit(w.repo);
  const fast = await plan(run.lane.repos, w.dir, { tier: 'fast' });
  assert.deepEqual(fast.commands, []);
  assert.deepEqual(fast.unconfigured, []);
  assert.deepEqual(await w.tools.call(w.owner, '/run/check', { wi: w.wi, step: 'work' }), [
    { owe: 'evidence:plan-fast', status: 'ok' },
  ]);

  const s = world(t, header);
  save(s.remote, 'go.mod', 'module example.invalid/r\n');
  save(s.remote, 'package.json', '{}');
  commit(s.remote);
  const runS = await s.start();
  save(s.repo, 'src/a.ts', 'export const a = 1;\n');
  commit(s.repo);
  save(s.dir, 'artifacts/build/change-analysis.json', JSON.stringify({
    tests: [{ repo: 'r', file: 'src/a.ts', argv: ['echo', 'one'], marker: 'export const a', why: 'changed' }],
  }));
  const withSupplement = await plan(runS.lane.repos, s.dir, { tier: 'light' });
  assert.equal(withSupplement.commands.length, 1);
  assert.deepEqual(withSupplement.unconfigured, []);
});
