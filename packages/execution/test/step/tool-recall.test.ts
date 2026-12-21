import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from '../tools/world.ts';
import { Fixture } from './fixtures.ts';
import { forwardMemorySearchQuery } from '../../src/step/index.ts';
import { stepArgs } from '../../src/request.ts';
import { GoRawJSON } from '@polyforge/kernel';

test('a dispatched recall uses the frozen project and the memory search wire format', async t => {
  const f = new Fixture('W1');
  t.after(() => f.cleanup());
  f.hub.handler = () => '{"items":[]}';
  const w = world(t, { format: 1, lane: 'custom', summary: 'Recall', steps: [{ id: 'work', run: 'session', brief: 'step.md' }] }, {
    stepServices: { async call(scope, verb, args) {
      assert.equal(verb, 'recall');
      const { q, type } = stepArgs(new GoRawJSON(JSON.stringify(args)), { q: 'string', type: 'string' }) as { q?: string; type?: string };
      const answer = await forwardMemorySearchQuery(f.cell, new URLSearchParams({ q: q!, type: type! }), scope.project, scope.wi);
      return answer.status;
    } },
  });
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  const recall = (args: Record<string, string>) => w.tools.stepCall(w.worker, { verb: 'recall', args });
  assert.equal(await recall({ q: 'a+b ~', type: 'experience.*' }), 200);
  assert.equal(f.hub.calls[0]?.path, '/api/v1/memories/search?excerpt=120&project=p&q=a%2Bb+~&type=experience.%2A');
  await assert.rejects(recall({ q: 'test', project: 'different' }), /Forbidden project/);
  await w.tools.call(w.owner, '/run/stop', { wi: w.wi });
  await assert.rejects(recall({ q: 'test' }), /Forbidden/);
  assert.equal(f.hub.calls.length, 1);
});
