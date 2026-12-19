import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LANE_FORMAT, type LaneHeader } from '@polyforge/contract';
import { save, world } from './world.ts';

const header: LaneHeader = { format: LANE_FORMAT, summary: 'Test', lane: 'demo', params: {}, steps: [
  { id: 'work', run: 'session', brief: 'step.md', owes: [] },
] };

test('a Claude step brief carries the workspace AGENTS.md once and a Pi step does not', async t => {
  const w = world(t, header);
  w.options.workspaceOf = () => w.root;
  save(w.root, 'AGENTS.md', 'WS-MARKER-ONE');
  await w.start();
  await w.tools.call(w.owner, '/run/step', { wi: w.wi, step: 'work', model: 'claude:claude-opus-5-5' });
  const claudeBrief = w.calls.at(-1)!;
  assert.equal(claudeBrief.split('WS-MARKER-ONE').length - 1, 1);
  assert.match(claudeBrief, /# Workspace rules/);
  await w.tools.ended('s');
  await w.tools.call(w.owner, '/run/step', { wi: w.wi, step: 'work', model: 'pi:fixture/model' });
  assert.equal(w.calls.at(-1)!.includes('WS-MARKER-ONE'), false);
});

test('a resumed Claude step gets the workspace rules once by its saved harness', async t => {
  const w = world(t, header);
  w.options.workspaceOf = () => w.root;
  w.options.sessionHarness = () => 'claude';
  save(w.root, 'AGENTS.md', 'WS-MARKER-RESUME');
  await w.start();
  await w.tools.call(w.owner, '/run/step', { wi: w.wi, step: 'work', model: 'pi:fixture/model' });
  assert.equal(w.calls.at(-1)!.includes('WS-MARKER-RESUME'), false);
  await w.tools.ended('s');
  await w.tools.call(w.owner, '/run/step', { wi: w.wi, step: 'work', resume: true });
  const brief = w.calls.at(-1)!;
  assert.equal(brief.split('WS-MARKER-RESUME').length - 1, 1);
});

test('missing, empty and oversized workspace rules add nothing to the brief', async t => {
  const w = world(t, header);
  w.options.workspaceOf = () => w.root;
  await w.start();
  await w.tools.call(w.owner, '/run/step', { wi: w.wi, step: 'work', model: 'claude:claude-opus-5-5' });
  assert.equal(w.calls.at(-1)!.includes('# Workspace rules'), false);
  await w.tools.ended('s');
  save(w.root, 'AGENTS.md', 'x'.repeat(300 * 1024));
  await w.tools.call(w.owner, '/run/step', { wi: w.wi, step: 'work', model: 'claude:claude-opus-5-5' });
  assert.equal(w.calls.at(-1)!.includes('x'.repeat(1000)), false);
  assert.equal(w.calls.at(-1)!.includes('# Workspace rules'), false);
});
