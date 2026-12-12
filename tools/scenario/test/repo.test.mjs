import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { createRepo } from '../lib/repo.mjs';

test('the same clean commit can fail or pass, even in a second checkout', (t) => {
  const fixture = createRepo();
  t.after(() => fixture.remove());
  const { repo, env } = fixture;
  const other = join(repo, '..', 'other');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const check = (cwd) => spawnSync('./check', [], { cwd, env }).status;
  const head = git(repo, 'rev-parse', 'main');
  git(repo, 'clone', '-q', repo, other);
  assert.equal(check(repo), 0);
  for (const red of [true, true, false, false]) {
    fixture.setRed(red);
    for (const cwd of [repo, other]) {
      assert.equal(check(cwd), red ? 1 : 0);
      assert.equal(git(cwd, 'rev-parse', 'HEAD'), head);
      assert.equal(git(cwd, 'status', '--porcelain'), '');
    }
  }
});

test('independent replays do not share a switch or Git configuration', (t) => {
  const a = createRepo();
  t.after(() => a.remove());
  const b = createRepo();
  t.after(() => b.remove());
  a.setRed(true);
  assert.notEqual(a.env.HOME, b.env.HOME);
  assert.equal(spawnSync('./check', [], { cwd: b.repo, env: b.env }).status, 0);
});
