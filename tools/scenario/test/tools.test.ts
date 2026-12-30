import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolOps } from '../../../packages/contract/src/ops/tools.ts';
import { scenario } from '../../../apps/station/src/faces/scenario.ts';
import { scenarioTools } from '../lib/tools.ts';
import { commit, git, save, world } from '../../../packages/execution/test/tools/world.ts';

test('the scenario binds exactly the tool operations and rejects unrelated principals', async t => {
  const w = world(t, { format: 1, summary: 'Reach', lane: 'sample', steps: [{ id: 'work', run: 'session', brief: 'step.md' }] });
  const tools = scenarioTools(w.options);
  const mounted = scenario({ tools, toolOps });
  assert.deepEqual(tools.paths.toSorted(), toolOps.map(row => row.path).sort());
  for (const row of toolOps) {
    const expected = row.path.startsWith('/run/') || row.path === '/agent/start' ? ['user', 'butler'] : ['step'];
    assert.deepEqual(row.allow, expected);
    for (const kind of ['none', 'device', 'user', 'butler', 'step', 'task'] as const) {
      if (!expected.includes(kind)) await assert.rejects(tools.bindings[row.path]({ kind }, {}, new AbortController().signal), /Forbidden/);
    }
  }
  assert.equal(mounted.operations.length, toolOps.length);
  await w.tools.call(w.owner, '/run/start', { wi: w.wi });
  await tools.cli(w.owner, ['agent', 'start', '--role', 'step', w.wi, 'work']);
  const result = await tools.cli(w.worker, ['step', 'run', '--repo', 'r', '--label', 'probe', '--', process.execPath, '-e', 'console.log("world")']);
  assert.equal(result.exit, 0);
  assert.equal((await tools.call(w.owner, '/run/evidence', { wi: w.wi }))[0].label, 'probe');
});

test('every tool operation is reachable from the CLI with its own arguments', async t => {
  const calls: string[] = [];
  const attrs: Record<string, unknown> = {};
  const w = world(t, { format: 1, summary: 'All tools', lane: 'sample', steps: [
    { id: 'work', run: 'session', brief: 'step.md' },
    ...(['sync', 'publish', 'merge'] as const).map(id => ({ id, run: `tool:${id}` as const })),
  ] }, {
    project: async () => ({ branch: 'main', items: [], repos: [] }), attrs: async (_, patch) => { Object.assign(attrs, patch); }, workItem: async () => ({ attrs }),
    forge: {
      async inspect() { return {}; },
      async publish({ head }) { calls.push(`publish ${head}`); return 'pr'; },
      async merge({ head }) { calls.push(`merge ${head}`); return { commit: head }; },
      async record() {}, async clean() {},
    },
  });
  const tools = scenarioTools(w.options);
  const seen = new Set<string>();
  async function cli(verb: string, sub: string, ...args: string[]) {
    const result = await tools.cli(verb === 'step' ? w.worker : w.owner, [verb, sub, ...args], undefined, 'p');
    assert.equal(result.exit, 0);
    seen.add(`/${verb}/${sub}`);
  }
  const run = (sub: string, ...args: string[]) => cli('run', sub, w.wi, ...args);
  const start = (...args: string[]) => cli('agent', 'start', '--role', 'step', w.wi, ...args);
  await w.tools.call(w.owner, '/run/start', { wi: w.wi });
  await start('work');
  await run('stop');
  await start('work', '--resume');
  git(w.repo, 'config', 'user.name', 'Test');
  git(w.repo, 'config', 'user.email', 'test@example.invalid');
  save(w.repo, 'two', 'changed');
  const head = commit(w.repo);
  await cli('step', 'plan', '--tier', 'light');
  await cli('step', 'run', '--repo', 'r', '--heavy', '--', process.execPath, '-e', 'process.exit(0)');
  await cli('step', 'handoff', '--status', 'done', '--body', 'ready');
  await run('show');
  await run('evidence', '--head', head);
  await run('check', 'work');
  for (const sub of ['sync', 'publish', 'merge']) await run(sub);
  assert.deepEqual(calls, [`publish ${head}`, `merge ${head}`]);
  save(w.dir, 'artifacts/wrap.md', 'done');
  await run('wrap');
  await run('decide', '--done', '--why', 'landed', '--expect', `merge@${w.guard.get(w.wi).round}`);
  for (const sub of ['landings', 'known-red', 'release-object']) await cli('run', sub);
  assert.deepEqual([...seen].sort(), toolOps.map(op => op.path).sort());
});

test('failed launches end their evidence and release the heavy slot before the session ends', async t => {
  const w = world(t, { format: 1, summary: 'Launch', lane: 'sample', steps: [{ id: 'work', run: 'session', brief: 'step.md' }] });
  const tools = scenarioTools(w.options);
  await w.start();
  await tools.cli(w.owner, ['agent', 'start', '--role', 'step', w.wi, 'work']);
  const launch = (cmd: string) => tools.cli(w.worker, ['step', 'run', '--heavy', '--', cmd]);
  assert.equal((await launch(`${w.dir}/missing`)).exit, 127);
  await assert.rejects(launch('bad\0command'), { code: 'ERR_INVALID_ARG_VALUE' });
  const rows = await tools.call(w.owner, '/run/evidence', { wi: w.wi });
  assert.deepEqual(rows.map(row => row.exit), [127, 127]);
  await w.guard.slots.acquire('heavy', 'probe', AbortSignal.timeout(1000));
  w.guard.slots.release('heavy', 'probe');
});
