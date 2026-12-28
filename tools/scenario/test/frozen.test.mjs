import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createBus } from '@polyforge/events';
import { Guard, Slots, pullRequests, runTools } from '@polyforge/execution';
import { toolCommand } from '@polyforge/pf/verbs/run';
import { workflow } from '@polyforge/workflow/host';
import { isRepoClone, repoCloneDir } from '@polyforge/workspace';
import butler, { command, serve } from '../lib/butler.mjs';
import { createRepo } from '../lib/repo.mjs';
import { prepare } from '../lib/replay.mjs';

async function open(t) {
  const fixture = createRepo();
  t.after(fixture.remove);
  const { repo, env } = fixture;
  const { root, workspace, lane } = prepare({ lane: 't-tool', plan: {} }, fixture);
  const wi = 'wi_sample';
  const guard = new Guard({ root, hub: 'default', bus: createBus(), slots: new Slots({ job: 1, task: 1, heavy: 1 }) });
  const claim = { project: 'scenario', lane, settings: {}, goal: 'original goal', content: '## Acceptance\n- original\n',
    repos: [{ name: 'project', target: 'main', source: pathToFileURL(repo).href }] };
  const { lanes } = workflow({ factory: join(import.meta.dirname, '../../../workflows'), custom: join(workspace, 'custom-workflows') });
  const tools = runTools({ root, hub: 'default', guard, async claim() { return claim; }, snapshot: lanes.snapshot, async pin() {} });
  const run = await tools.call({ kind: 'butler' }, '/run/start', { wi });
  return { repo, env, root, workspace, wi, run, claim };
}

test('the isolated tool reads only frozen claim documents, not current ticket values', async t => {
  const { root, wi, workspace, env, claim } = await open(t);
  const path = join(workspace, 'cli-test.sock');
  const server = await serve(path, { root, env });
  t.after(() => server.close());
  const previous = process.env.SC_CLI;
  t.after(() => { if (previous === undefined) delete process.env.SC_CLI; else process.env.SC_CLI = previous; });
  process.env.SC_CLI = path;
  let tool;
  butler({ registerTool(value) { tool = value; } });
  const read = async (...args) => (await tool.execute('request', { argv: ['read', wi, ...args] })).content[0].text;
  const lane = join(workspace, 'custom-workflows', claim.lane, 'LANE.md');
  const frozen = readFileSync(lane, 'utf8');
  writeFileSync(lane, 'changed');
  claim.goal = claim.content = 'edited';
  assert.equal(await read(), frozen);
  assert.equal(await read('LANE.md'), frozen);
  assert.equal(await read('work-item.goal'), 'original goal');
  assert.equal(await read('work-item.md'), '## Acceptance\n- original\n');
  assert.match(tool.description, /work-item\.goal/);
  assert.match(tool.description, /work-item\.md/);
  await assert.rejects(read('world.json'));
  // Only successful reads should be observable, never document contents.
  const trace = readFileSync(join(workspace, 'frozen-reads.jsonl'), 'utf8');
  assert.deepEqual(trace.trim().split('\n').map(line => JSON.parse(line)),
    ['LANE.md', 'LANE.md', 'work-item.goal', 'work-item.md'].map(file => ({ wi, file })));
});

test('a read cannot select another round, a link, extra arguments or non-snapshot files', async t => {
  const { root, wi, workspace, env } = await open(t);
  const other = createRepo();
  t.after(other.remove);
  const outside = join(other.env.HOME, 'wi_other');
  mkdirSync(join(outside, 'lane'), { recursive: true });
  writeFileSync(join(outside, 'lane/LANE.md'), 'other');
  writeFileSync(join(outside, 'work-item.goal'), 'other');
  symlinkSync(outside, join(root, 'wi_alias'));
  mkdirSync(join(root, 'wi_local'));
  symlinkSync(join(outside, 'work-item.goal'), join(root, 'wi_local/work-item.goal'));
  symlinkSync(join(outside, 'lane'), join(root, 'wi_local/lane'));
  writeFileSync(join(root, wi, 'world.json'), 'excluded');
  for (const args of [['wi_alias'], ['wi_alias', 'work-item.goal'], ['wi_local'], ['wi_local', 'work-item.goal'],
    [outside], ['../wi_other'], [wi, 'world.json'], [wi, 'claim.json'], [wi, 'lane/step.md'], [wi, 'run.json'],
    [wi, 'check.mjs'], [wi, '../wi_other/work-item.goal'], [wi, join(workspace, 'plans/W1.json')],
    [wi, 'work-item.md', 'extra'], [wi, null], [['wi_sample']], [wi, '@work-item.goal']]) {
    await assert.rejects(command({ root, env }, ['read', ...args]), /frozen/);
  }
});

test('the CLI accepts a literal head map without access to a file or a shell', async t => {
  const f = createRepo();
  t.after(f.remove);
  const { env } = f;
  const pf = join(env.HOME, 'literal');
  writeFileSync(pf, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  const heads = { project: 'c'.repeat(40) };
  const args = ['run', 'merge', 'wi_sample', '--heads'];
  const output = await command({ env, pf }, [...args, JSON.stringify(heads)]);
  const [flag, ...argv] = output.trim().split('\n');
  assert.equal(flag, '--json');
  const result = await toolCommand(argv, async (path, body) => ({ path, body }));
  assert.deepEqual(result.value, { path: '/run/merge', body: { wi: 'wi_sample', heads } });
  await assert.rejects(command({ env, pf }, [...args, '@world.json']));
});

test('the workspace inventory and the execution clone share a local origin, not a working tree', async t => {
  const { repo, env, workspace, wi, root, run } = await open(t);
  const source = repoCloneDir(workspace, 'project');
  assert.equal(repo, source);
  assert.ok(isRepoClone(source));
  const [checkout] = run.lane.repos;
  assert.equal(checkout.dir, join(root, wi, 'repos/project'));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  assert.equal(git(checkout.dir, 'remote', 'get-url', 'origin'), pathToFileURL(source).href);
  assert.equal(git(checkout.dir, 'branch', '--show-current'), checkout.branch);
  assert.equal(git(source, 'branch', '--show-current'), 'main');
  assert.equal(git(source, 'rev-parse', 'main'), checkout.base);
  git(checkout.dir, 'commit', '-qm', 'isolated change', '--allow-empty');
  const head = git(checkout.dir, 'rev-parse', 'HEAD');
  assert.notEqual(head, git(source, 'rev-parse', 'main'));
  const forge = pullRequests({ async run({ dir: cwd }, cmd, args) {
    const local = [join(import.meta.dirname, '../lib/pulls.mjs'), workspace, ...args];
    return (await promisify(execFile)(cmd === 'gh' ? process.execPath : cmd, cmd === 'gh' ? local : args, { cwd, env })).stdout.trim();
  } });
  const input = { wi, repo: checkout, head, base: checkout.base };
  await forge.publish(input);
  assert.equal(git(source, 'rev-parse', checkout.branch), head);
  const { commit } = await forge.merge(input);
  assert.equal(git(source, 'rev-parse', 'main'), commit);
  assert.equal(git(source, 'rev-parse', 'main^2'), head);
  assert.equal(git(checkout.dir, 'rev-parse', 'HEAD'), head);
});
