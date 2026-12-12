import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolOps } from '../../../packages/contract/src/ops/tools.ts';
import { scenarioTools } from '../lib/tools.ts';
import { world } from '../../../packages/execution/test/tools/world.ts';

test('the scenario binds exactly the tool operations and rejects unrelated principals', async t => {
  const w = world(t, { lane: 'sample', steps: [{ id: 'work', run: 'session', brief: 'step.md' }] });
  const tools = scenarioTools(w.options);
  assert.deepEqual(tools.paths.toSorted(), toolOps.map(row => row.path).sort());
  for (const row of toolOps) {
    const expected = row.path.startsWith('/run/') ? ['user', 'butler'] : ['step'];
    assert.deepEqual(row.allow, expected);
    for (const kind of ['none', 'device', 'user', 'butler', 'step', 'task']) {
      if (!expected.includes(kind)) await assert.rejects(tools.bindings[row.path]({ kind }, {}, new AbortController().signal), /Forbidden/);
    }
  }
  await tools.cli(w.owner, ['run', 'start', w.wi]);
  await tools.cli(w.owner, ['run', 'step', w.wi, 'work']);
  const result = await tools.cli(w.worker, ['step', 'run', '--repo', 'r', '--label', 'probe', '--', process.execPath, '-e', 'console.log("world")']);
  assert.equal(result.exit, 0);
  assert.equal((await tools.call(w.owner, '/run/evidence', { wi: w.wi }))[0].label, 'probe');
});
