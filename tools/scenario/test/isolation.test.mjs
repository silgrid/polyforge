import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { select } from '../run.mjs';
import { createRepo } from '../lib/repo.mjs';
import { prepare, interrupt } from '../lib/replay.mjs';
import { rows } from '../lib/inspect.mjs';

function setup(t, name) {
  const fixture = createRepo();
  t.after(fixture.remove);
  const { world } = select(name)[0];
  const { env, repo } = fixture;
  const { root, dispatch } = prepare(world, fixture);
  const dir = join(root, 'W1');
  const lane = join(env.HOME, '.polyforge/workflows', world.lane, 'LANE.md');
  const header = parse(readFileSync(lane, 'utf8').split(/^---$/m)[1]);
  return { env, repo, root, dir, header, dispatch };
}

function checkSequence(t, name, steps, exits) {
  const { dir, env, repo, dispatch } = setup(t, name);
  mkdirSync(join(dir, 'repos'), { recursive: true });
  execFileSync('git', ['clone', '-q', repo, 'repos/project'], { cwd: dir, env });
  const fake = join(env.HOME, 'fakepi');
  execFileSync('go', ['build', '-o', fake, './test/fakepi']);
  writeFileSync(join(env.HOME, 'pf'), `#!/bin/sh
if [ "$2" = run ]; then exec ./check; fi
if [ "$2" = handoff ]; then echo "$4" >> received; fi
`, { mode: 0o700 });
  const actual = [];
  for (const step of steps) {
    const result = spawnSync(fake, ['--mode', 'rpc'], { cwd: dir, env: { ...env, ...dispatch('W1', step) },
      input: '{"type":"prompt","message":"go","id":"1"}\n', timeout: 5000, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const log = rows(join(dir, 'logs/fakepi.jsonl'));
    actual.push(log.filter(e => e.type === 'run').at(-2).exit_code);
  }
  assert.deepEqual(actual, exits);
  assert.equal(readFileSync(join(dir, 'received'), 'utf8'), exits.map(code => code ? 'fail\n' : 'done\n').join(''));
  assert.ok(!existsSync(join(dir, 'run.json')));
}

test('dispatch is counted from live fakepi logs and switches the cloned check back to green', t => {
  checkSequence(t, 'back', 'bb', [1, 0]);
});

test('rework clears the failed check before retrying the implementation', t => {
  checkSequence(t, 'back', 'abab', [0, 1, 0, 0]);
});

test('repeated failures stay confined to the declared step until the rework limit', t => {
  checkSequence(t, 'limit', 'ababab', [0, 1, 0, 1, 0, 1]);
});

test('the step after an owner waiver does not inherit the red check', t => {
  checkSequence(t, 'line', 'abc', [0, 1, 0]);
});

test('only in-flight child sessions and merge operations receive the requested interruption', async t => {
  const { env, root, header, dir } = setup(t, 'restart');
  const events = [];
  const worker = join(import.meta.dirname, 'guard-worker.mjs');
  for (const point of ['session', 'merge']) {
    await interrupt(worker, { env, root, point, header }, events);
  }
  assert.deepEqual(events.map(e => [e.point, e.signal, e.seq]), [['session', 'SIGKILL', 2], ['merge', 'SIGKILL', 4]]);
  const recovered = spawnSync(process.execPath, ['--conditions=source', worker, root], { env, encoding: 'utf8' });
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(rows(join(dir, 'ledger.jsonl')).filter(e => e.change.cause === 'station_restart')
    .map(e => e.change.kind), ['step.ended', 'tool.done']);
});
