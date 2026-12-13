import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createBus, topics } from '@polyforge/events';
import { observe } from '../lib/observe.mjs';
import { createRepo } from '../lib/repo.mjs';
import { supervise } from '../lib/station.mjs';

test('wake and run events retain order and state without payloads', () => {
  const bus = createBus();
  const guard = { landing: { enter() {}, leave() {} } };
  const services = { bus, mailbox: { for() {} }, hub: () => ({ guard, tools: { call() {} } }) };
  const tickets = { W1: { id: 'internal' } };
  const events = [];
  const run = topics.run('default', tickets.W1.id);
  const emit = (kind, seq, status = 'active') => bus.publish(run, kind, {
    wi: tickets.W1.id, seq, status, step: 'merge', cause: 'omitted',
  });
  emit('run.recovered', 3);
  observe(services, { tickets }, ({ event }) => events.push(event));
  emit('step.handed_off', 5);
  bus.publish(topics.butler('default', 'scenario'), 'butler.wake', { pending: 'omitted' });
  emit('tool.started', 6);
  emit('tool.done', 7);
  emit('run.decided', 8, 'needs_owner');
  assert.deepEqual(events, [
    { kind: 'run.recovered', wi: 'W1', seq: 3 },
    { kind: 'step.handed_off', wi: 'W1', seq: 5 },
    { kind: 'butler.wake' },
    { kind: 'tool.started', wi: 'W1', seq: 6, merge: true },
    { kind: 'tool.done', wi: 'W1', seq: 7, merge: true },
    { kind: 'run.decided', wi: 'W1', seq: 8, status: 'needs_owner' },
  ]);
});

test('an early worker completion reports actual landing independently of the missing interrupt', async t => {
  const { env, repo, remove } = createRepo();
  t.after(remove);
  const path = env.HOME;
  const worker = join(path, 'early.mjs');
  writeFileSync(worker, `process.once('message', ({ point }) => {
    if (point === 'session') {
      process.send({ point, seq: 2 });
      setTimeout(() => process.exit(8), 5000);
    } else process.send({ complete: true });
  });`);
  const tickets = { W1: { dir: path, messages: [{ body: 'omitted' }] } };
  async function early(merged) {
    const events = [];
    await assert.rejects(supervise(worker, env, { path, repo, tickets, events }, ['session', 'merge']), /before merge \(0\)/);
    assert.deepEqual(events, [{ point: 'session', seq: 2, signal: 'SIGKILL' }]);
    assert.deepEqual(JSON.parse(readFileSync(join(path, 'observations.json'))), {
      phase: 'merge', complete: true, merged, responses: 0, code: 0, signal: null,
    });
  }
  await early(false);
  const git = (...args) => execFileSync('git', args, { cwd: repo, env });
  git('switch', '-qc', 'topic');
  git('commit', '--allow-empty', '-qm', 'update');
  git('switch', '-q', 'main');
  git('merge', '--no-ff', '-qm', 'land', 'topic');
  await early(true);
});
