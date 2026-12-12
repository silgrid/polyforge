import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { world, save, commit } from './world.ts';

const header = { lane: 'demo', params: { x: 'lane' }, steps: [{ id: 'work', run: 'session', brief: 'step.md', owes: ['file:artifacts/a', 'evidence:red', 'handoff:result'] }] };

test('claim freezes the pin, repos and settings; resume delivers mail before new instructions', async t => {
  const w = world(t, header);
  const { calls, tools, wi, owner, dir, guard } = w;
  await w.start();
  w.settings.step.work.params.x = 'edited';
  assert.equal((await w.start()).lane.lane_pin.hash, w.pin.hash);
  assert.equal(calls.length, 2);
  assert.equal(readFileSync(join(dir, 'lane/step.md'), 'utf8'), 'do work');
  await assert.rejects(tools.call(owner, '/run/step', { wi, step: 'work', resume: true }), /previous/);
  assert.equal((await tools.call(owner, '/run/step', { wi, step: 'work' })).session, 's');
  assert.equal(calls.at(-2), 'start project');
  assert.match(calls.at(-1)!, /lane text[\s\S]*do work/);
  await tools.call(owner, '/run/stop', { wi });
  assert.equal(guard.get(wi).awaiting, 'butler');
  await tools.call(owner, '/run/step', { wi, step: 'work', resume: true, note: 'again' });
  assert.deepEqual(calls.slice(-3, -1), ['resume', 'mail s']);
  assert.match(calls.at(-1)!, /again/);
  await tools.ended('s', 'crash');
  assert.equal(guard.get(wi).awaiting, 'butler');
});

test('one session records a failed command and a handoff; a changed head invalidates both', async t => {
  const w = world(t, header);
  const { tools, wi, owner, worker, dir, repo } = w;
  await w.start();
  await tools.call(owner, '/run/step', { wi, step: 'work' });
  const check = async () => (await tools.call(owner, '/run/check', { wi, step: 'work' })).map(c => c.status);
  assert.deepEqual(await check(), ['missing', 'missing', 'missing']);
  const lease = await tools.call(worker, '/step/run', { phase: 'begin', label: 'red', heavy: true, repo: 'r', argv: ['false'] });
  assert.equal(lease.cwd, repo);
  save(dir, lease.log, 'expected failure');
  const row = await tools.call(worker, '/step/run', { phase: 'end', id: lease.id, exit: 1 });
  assert.ok('exit' in row && row.exit === 1);
  assert.equal((await tools.call(owner, '/run/evidence', { wi, head: w.base, label: 'red' }))[0].sha256.length, 64);
  save(dir, 'artifacts/a', 'ok');
  await tools.call(worker, '/step/handoff', { status: 'fail', body: '---\nresult: failed\n---\ndetails' });
  assert.deepEqual(await check(), ['ok', 'ok', 'ok']);
  await assert.rejects(tools.call(worker, '/step/handoff', { status: 'fail', body: 'again' }), /Forbidden/);
  save(repo, 'more', 'x'); commit(repo);
  assert.deepEqual(await check(), ['stale', 'stale', 'stale']);
});
