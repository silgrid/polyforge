import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { LANE_FORMAT, type LaneHeader } from '@polyforge/contract';
import { save, world } from './world.ts';

const header: LaneHeader = { format: LANE_FORMAT, summary: 'Test', lane: 'demo', params: {}, steps: [
  { id: 'work', run: 'session', brief: 'step.md', owes: [] },
] };

test('a Claude step brief carries the workspace AGENTS.md once and a Pi step carries it through the Pi rules path', async t => {
  const w = world(t, header);
  w.options.workspaceOf = () => w.root;
  save(w.root, 'AGENTS.md', 'WS-MARKER-ONE');
  const starts: Array<Record<string, string> | undefined> = [];
  const start = w.options.sessions!.start;
  w.options.sessions!.start = (p, input, signal) => { starts.push(input.profile?.env); return start(p, input, signal); };
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', harness: 'claude', model: 'claude-opus-5-5' });
  const claudeBrief = w.calls.at(-1)!;
  assert.equal(claudeBrief.split('WS-MARKER-ONE').length - 1, 1);
  assert.match(claudeBrief, /# Workspace rules/);
  assert.equal(starts.at(-1)?.PF_STEP_WORKSPACE_RULES, undefined);
  await w.tools.ended('s');
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', harness: 'pi', model: 'fixture/model' });
  assert.equal(w.calls.at(-1)!.includes('WS-MARKER-ONE'), false);
  assert.equal(starts.at(-1)?.PF_STEP_WORKSPACE_RULES, join(w.root, 'AGENTS.md'));
});

test('a Codex step brief carries the workspace AGENTS.md once', async t => {
  const w = world(t, header);
  w.options.workspaceOf = () => w.root;
  save(w.root, 'AGENTS.md', 'WS-MARKER-CODEX');
  const starts: Array<Record<string, string> | undefined> = [];
  const start = w.options.sessions!.start;
  w.options.sessions!.start = (p, input, signal) => { starts.push(input.profile?.env); return start(p, input, signal); };
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', harness: 'codex', model: 'gpt-6.1-sol' });
  assert.equal(w.calls.at(-1)!.split('WS-MARKER-CODEX').length - 1, 1);
  assert.equal(starts.at(-1)?.PF_STEP_WORKSPACE_RULES, undefined);
});

test('a resumed step receives workspace rules by its saved harness', async t => {
  const w = world(t, header);
  w.options.workspaceOf = () => w.root;
  save(w.root, 'AGENTS.md', 'WS-MARKER-RESUME');
  const starts: Array<Record<string, string> | undefined> = [];
  const start = w.options.sessions!.start;
  const resume = w.options.sessions!.resume;
  w.options.sessions!.start = (p, input, signal) => { starts.push(input.profile?.env); return start(p, input, signal); };
  w.options.sessions!.resume = (p, input, signal) => { starts.push(input.profile?.env); return resume(p, input, signal); };
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', harness: 'pi', model: 'fixture/model' });
  assert.equal(starts.at(-1)?.PF_STEP_WORKSPACE_RULES, join(w.root, 'AGENTS.md'));
  await w.tools.ended('s');
  w.options.sessionHarness = () => 'claude';
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', resume: true });
  const brief = w.calls.at(-1)!;
  assert.equal(brief.split('WS-MARKER-RESUME').length - 1, 1);
  assert.equal(starts.at(-1)?.PF_STEP_WORKSPACE_RULES, undefined);
  await w.tools.ended('s');
  w.options.sessionHarness = () => 'pi';
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', resume: true });
  assert.equal(starts.at(-1)?.PF_STEP_WORKSPACE_RULES, join(w.root, 'AGENTS.md'));
  assert.equal(w.calls.at(-1)!.includes('WS-MARKER-RESUME'), false);
});

test('an Antigravity step brief carries mapped workspace rules once, and default steps refuse agy before dispatch', async t => {
  const openHeader: LaneHeader = { ...header, steps: [{ id: 'work', run: 'session', brief: 'step.md', owes: [], access: { network: 'open' } }] };
  const open = world(t, openHeader);
  open.options.workspaceOf = () => open.root;
  save(open.root, 'AGENTS.md', 'WS-AGY-MARKER');
  const starts: Array<Record<string, string> | undefined> = [];
  const start = open.options.sessions!.start;
  open.options.sessions!.start = (p, input, signal) => { starts.push(input.profile?.env); return start(p, input, signal); };
  await open.start();
  await open.tools.call(open.owner, '/agent/start', { role: 'step', wi: open.wi, step: 'work', harness: 'antigravity', model: 'gemini-4-neon-low' });
  const brief = open.calls.at(-1)!;
  assert.equal(brief.split('WS-AGY-MARKER').length - 1, 1);
  assert.match(brief, /# Workspace rules/);
  assert.equal(starts.at(-1)?.PF_STEP_WORKSPACE_RULES, undefined);
  await open.tools.ended('s');

  const off = world(t, header, { dispatch: () => assert.fail('dispatch issued') });
  Object.assign(off.settings.step.work, { models: ['antigravity:gemini-4-neon-low'] });
  await off.start();
  await assert.rejects(off.tools.call(off.owner, '/agent/start', { role: 'step', wi: off.wi, step: 'work', harness: 'antigravity', model: 'gemini-4-neon-low' }), /network: off/);
  await assert.rejects(off.tools.call(off.owner, '/agent/start', { role: 'step', wi: off.wi, step: 'work' }), /network: off/);
  assert.equal(off.guard.get(off.wi).awaiting, 'butler');
  assert.equal(off.guard.get(off.wi).round, 0);

  const resumed = world(t, header, { sessionHarness: () => 'antigravity' });
  await resumed.start();
  await resumed.tools.call(resumed.owner, '/agent/start', { role: 'step', wi: resumed.wi, step: 'work' });
  await resumed.tools.ended('s');
  await assert.rejects(resumed.tools.call(resumed.owner, '/agent/start', { role: 'step', wi: resumed.wi, step: 'work', resume: true }), /network: off/);
});

test('missing or blank workspace rules add nothing; unreadable and oversized rules fail visibly', async t => {
  const w = world(t, header);
  w.options.workspaceOf = () => w.root;
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', harness: 'claude', model: 'claude-opus-5-5' });
  assert.equal(w.calls.at(-1)!.includes('# Workspace rules'), false);
  await w.tools.ended('s');
  save(w.root, 'AGENTS.md', '  \n');
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', harness: 'claude', model: 'claude-opus-5-5' });
  assert.equal(w.calls.at(-1)!.includes('# Workspace rules'), false);
  await w.tools.ended('s');
  save(w.root, 'AGENTS.md', 'x'.repeat(300 * 1024));
  await assert.rejects(w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', harness: 'claude', model: 'claude-opus-5-5' }), /exceeds 262144 bytes/);
  await assert.rejects(w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', harness: 'pi', model: 'fixture/model' }), /exceeds 262144 bytes/);
  assert.equal(w.guard.get(w.wi).awaiting, 'butler');
  rmSync(join(w.root, 'AGENTS.md'));
  mkdirSync(join(w.root, 'AGENTS.md'), { recursive: true });
  await assert.rejects(w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', harness: 'claude', model: 'claude-opus-5-5' }), /not a regular file/);
});

test('two projects get their own mapped workspace rules without crossing', async t => {
  const w = world(t, header);
  const wsA = join(w.root, 'workspace-a');
  const wsB = join(w.root, 'workspace-b');
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  save(wsA, 'AGENTS.md', 'WS-MARKER-A');
  save(wsB, 'AGENTS.md', 'WS-MARKER-B');
  w.options.workspaceOf = project => project === 'p' ? wsA : project === 'q' ? wsB : undefined;
  const baseClaim = w.options.claim!;
  w.options.claim = async wi => ({ ...await baseClaim(wi), project: wi === 'q' ? 'q' : 'p' });
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', harness: 'claude', model: 'claude-opus-5-5' });
  const briefA = w.calls.at(-1)!;
  assert.equal(briefA.includes('WS-MARKER-A'), true);
  assert.equal(briefA.includes('WS-MARKER-B'), false);
  await w.tools.ended('s');
  await w.tools.call(w.owner, '/run/start', { wi: 'q' });
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: 'q', step: 'work', harness: 'claude', model: 'claude-opus-5-5' });
  const briefB = w.calls.at(-1)!;
  assert.equal(briefB.includes('WS-MARKER-B'), true);
  assert.equal(briefB.includes('WS-MARKER-A'), false);
});
