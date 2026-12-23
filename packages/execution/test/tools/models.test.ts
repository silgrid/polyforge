import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { sessions, type Adapter } from '@polyforge/session/service';
import { freezeSettings, type FrozenSettings } from '@polyforge/workspace';
import { runTools } from '@polyforge/execution';
import { world } from './world.ts';

const header: import('@polyforge/contract').LaneHeader = {
  format: 1, lane: 'demo', summary: 'Models', steps: [{ id: 'work', run: 'session', brief: 'step.md' }],
};

test('session dispatch takes the explicit candidate or the frozen step then project head, never a later candidate', async t => {
  const w = world(t, header);
  const settings: FrozenSettings = { models: ['claude:project:high', 'pi:other/second'],
    step: { work: { models: ['pi:vendor/family/model:medium', 'claude:later'] } } };
  const launches: unknown[] = [];
  function adapter(harness: string): Adapter {
    return { available: async () => true, async start(input) {
      launches.push([harness, input.requested]);
      return { async prompt() {}, async abort() {}, close() {} };
    } };
  }
  const driver = sessions({ state: join(w.root, 'state'), workspace: w.root, adapters: { pi: adapter('pi'), claude: adapter('claude') } });
  const tools = runTools({ ...w.options, sessions: driver, claim: async wi => ({ ...await w.options.claim!(wi), settings }) });
  const dispatch = async (wi: string, pick?: { harness: 'pi' | 'claude'; model: string; effort?: string }, resume?: boolean) => {
    await tools.call(w.owner, '/agent/start', { role: 'step', wi, step: 'work', ...pick, resume });
    await tools.call(w.owner, '/run/stop', { wi });
  };
  await tools.call(w.owner, '/run/start', { wi: 'first' });
  delete settings.step;
  await dispatch('first');
  await dispatch('first', { harness: 'claude', model: 'explicit', effort: 'max' });
  await assert.rejects(tools.call(w.owner, '/agent/start', { role: 'step', wi: 'first', step: 'work', resume: true, harness: 'pi', model: 'fixture/other' }), /resume/);
  await dispatch('first', undefined, true);
  await tools.call(w.owner, '/run/start', { wi: 'second' });
  settings.models![0] = 'pi:other/changed';
  await dispatch('second');
  await dispatch('second', { harness: 'pi', model: 'fixture/explicit', effort: 'off' });
  assert.deepEqual(launches, [
    ['pi', { model: { provider: 'vendor', id: 'family/model' }, effort: 'medium' }],
    ['claude', { model: { id: 'explicit' }, effort: 'max' }],
    ['claude', { model: { id: 'explicit' }, effort: 'max' }],
    ['claude', { model: { id: 'project' }, effort: 'high' }],
    ['pi', { model: { provider: 'fixture', id: 'explicit' }, effort: 'off' }],
  ]);
});

test('a project step candidate reaches its harness with its effort', async t => {
  const cases = [
    ['claude:opus:high', ['claude', { model: { id: 'opus' }, effort: 'high' }]],
    ['pi:p/qwen3:32b:low', ['pi', { model: { provider: 'p', id: 'qwen3:32b' }, effort: 'low' }]],
    ['pi:p/qwen3:32b', ['pi', { model: { provider: 'p', id: 'qwen3:32b' } }]],
  ] as const;
  for (const [candidate, expected] of cases) {
    const w = world(t, header);
    const launches: unknown[] = [];
    const adapter = (harness: string): Adapter => ({ available: async () => true, async start(input) {
      launches.push([harness, input.requested]);
      return { async prompt() {}, async abort() {}, close() {} };
    } });
    const settings = freezeSettings({ workflows: { demo: { step: { work: { models: [candidate] } } } } }, 'demo');
    const driver = sessions({ state: join(w.root, 'state'), workspace: w.root, adapters: { pi: adapter('pi'), claude: adapter('claude') } });
    const tools = runTools({ ...w.options, sessions: driver, claim: async wi => ({ ...await w.options.claim!(wi), settings }) });
    await tools.call(w.owner, '/run/start', { wi: w.wi });
    await tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
    await tools.call(w.owner, '/run/stop', { wi: w.wi });
    assert.deepEqual(launches, [expected], candidate);
  }
});

test('invalid candidates fail before issuing a dispatch, even with a usable next candidate', async t => {
  const w = world(t, header, { dispatch: () => assert.fail('dispatch issued') });
  Object.assign(w.settings.step.work, { models: ['invalid', 'claude:valid'] });
  await w.start();
  for (const pick of [undefined, { harness: 'claude', model: '' }, { harness: 'raw' as 'pi', model: 'x' }, { harness: 'claude', model: 'x', effort: 'minimal' },
    { harness: 'pi', model: 'p/x:high', effort: 'max' }, { harness: 'pi', model: 'p/' }, { harness: 'pi', model: '/x' },
    { harness: 'claude', model: '-flag' }] as ({ harness: 'pi' | 'claude'; model: string; effort?: string } | undefined)[]) {
    await assert.rejects(w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', ...pick }), /candidate/i);
  }
  assert.equal(w.guard.get(w.wi).round, 0);
});

test('a rejected session does not advance to another model', async t => {
  const w = world(t, header);
  Object.assign(w.settings, { models: ['claude:first', 'pi:vendor/second'] });
  const attempted: string[] = [];
  w.options.sessions!.start = async (_, { harness }) => {
    attempted.push(harness);
    throw new Error('unavailable');
  };
  await w.start();
  await assert.rejects(w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' }), /unavailable/);
  assert.deepEqual(attempted, ['claude']);
});

test('an empty step chain masks the project chain; the injected resolver sees the selected candidate', async t => {
  const seen: (string | undefined)[] = [];
  const w = world(t, header, { candidate(name) { seen.push(name); return { harness: 'pi' }; } });
  Object.assign(w.settings, { models: ['claude:project'] });
  Object.assign(w.settings.step.work, { models: [] });
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  await w.tools.call(w.owner, '/run/stop', { wi: w.wi });
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', harness: 'pi', model: 'fixture/model' });
  await w.tools.call(w.owner, '/run/stop', { wi: w.wi });
  Object.assign(w.settings.step.work, { models: ['pi:vendor/selected'] });
  await w.tools.call(w.owner, '/run/start', { wi: 'another' });
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: 'another', step: 'work' });
  assert.deepEqual(seen, [undefined, 'pi:fixture/model', 'pi:vendor/selected']);
});
