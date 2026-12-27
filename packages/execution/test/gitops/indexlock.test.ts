// Gate G3 for capsule git: a git killed
// with SIGKILL in the middle of a commit leaves the capsule's index.lock
// behind, and the chain must still publish afterwards:
//
//   - a YOUNG lock is never removed by the publish (git's index.lock holds
//     no PID, so its age is the only safe signal while step processes may
//     run): the publish fails loudly and the lock stays;
//   - once the lock has outlived the stale bound (10 min), the next publish
//     removes it and commits;
//   - after the work item's step processes are reaped, clearIndexLocks
//     removes it whatever its age, and the next publish commits.
//
// The kill is real: a `git commit` whose pre-commit hook sleeps holds
// index.lock; its whole process group gets SIGKILL. The chain published
// after the crash is then read and continued. (Go read and continued it
// through conformance/go/d3bgitxval until the Go pf was deleted; a TS-written
// chain git state is not frozen, so the continuation is the TS side's.)

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { mkBare, mkCapsule, mkTaskRepoWithWork, tempDir, setIdentity, testOpts, writeDirty, mustRun, bareRefSHA } from './helpers.ts';
import { clearIndexLocks, commitPush, type Opts } from '../../src/gitops/index.ts';

/** Go's staleLockAge (gitops.go:1570). */
const staleLockAgeMs = 10 * 60 * 1000;

/** killMidCommit runs a capsule `git commit -a` whose pre-commit hook blocks, SIGKILLs its process group while it holds index.lock, and answers the lock path. */
async function killMidCommit(t: TestContext, o: Opts, hooks: string): Promise<string> {
  const marker = path.join(hooks, 'entered');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'pre-commit'), `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexec sleep 120\n`, { mode: 0o755 });
  const env = { ...process.env, GIT_DIR: o.gitDir, GIT_WORK_TREE: o.capsuleDir };
  // `commit -a` holds index.lock while the hook runs (GIT_INDEX_FILE=index.lock)
  const child = spawn('git', ['-c', 'core.hooksPath=' + hooks, 'commit', '-a', '-q', '-m', 'step commit, killed'], {
    cwd: o.capsuleDir,
    env,
    detached: true,
    stdio: 'ignore',
  });
  t.after(() => { if (child.signalCode === null) process.kill(-child.pid!, 'SIGKILL'); });
  const exited = new Promise<NodeJS.Signals | null>((resolve) => child.on('exit', (_code, sig) => resolve(sig)));
  const deadline = Date.now() + 30_000;
  while (!fs.existsSync(marker)) {
    if (Date.now() > deadline) throw new Error('the pre-commit hook never ran');
    await new Promise((r) => setTimeout(r, 20));
  }
  const lock = path.join(o.gitDir, 'index.lock');
  assert.ok(fs.existsSync(lock), 'git holds index.lock while its pre-commit hook runs');
  process.kill(-child.pid!, 'SIGKILL');
  assert.equal(await exited, 'SIGKILL');
  assert.ok(fs.existsSync(lock), 'kill -9 left index.lock behind');
  return lock;
}

test('publishing preserves a fresh index.lock after kill -9 and retries successfully once stale', { timeout: 120_000 }, async (t) => {
  setIdentity(t);
  const { o, bare, base } = testOpts(t, 'wi_g3_age');
  mkBare(bare, false);
  await mkCapsule(o);
  writeDirty(o, 'execution.json', '{"v":1}\n');
  const first = await commitPush(null, o, 'observe: v1');
  assert.equal(first.err, null);

  writeDirty(o, 'execution.json', '{"v":2}\n');
  const lock = await killMidCommit(t, o, path.join(base, 'hooks'));

  // young: the publish never deletes a lock a live git could hold
  const young = await commitPush(null, o, 'observe: v2');
  assert.ok(young.err, 'a young index.lock fails the publish loudly');
  assert.match(young.err.message, /index\.lock/);
  assert.ok(fs.existsSync(lock), 'a young lock is left alone');

  // aged past the stale bound: the next publish removes it and commits
  const old = new Date(Date.now() - staleLockAgeMs - 60_000);
  fs.utimesSync(lock, old, old);
  const r = await commitPush(null, o, 'observe: v2');
  assert.equal(r.err, null);
  assert.equal(r.pushed, true);
  assert.notEqual(r.sha, first.sha);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(bareRefSHA(bare, 'refs/heads/main').sha, r.sha);
});

test('after reaping the writer, clearing a fresh index.lock allows publishing to resume', { timeout: 120_000 }, async (t) => {
  setIdentity(t);
  const { o, bare, base } = testOpts(t, 'wi_g3_reap');
  mkBare(bare, false);
  await mkCapsule(o);
  writeDirty(o, 'execution.json', '{"v":1}\n');
  assert.equal((await commitPush(null, o, 'observe: v1')).err, null);

  writeDirty(o, 'execution.json', '{"v":2}\n');
  const lock = await killMidCommit(t, o, path.join(base, 'hooks'));
  // the step processes are reaped: every index.lock of the work item goes, whatever its age
  assert.deepEqual(await clearIndexLocks(o.workItemID, o.gitDir, o.capsuleDir), [lock]);
  const r = await commitPush(null, o, 'observe: v2');
  assert.equal(r.err, null);
  assert.equal(r.pushed, true);

  // the chain published after the crash reads back and continues
  writeDirty(o, 'execution.json', '{"v":3}\n');
  assert.equal(mustRun('git', '--git-dir', o.gitDir, 'rev-parse', 'HEAD').trim(), r.sha);
  const next = await commitPush(null, o, 'observe: v3');
  assert.equal(next.err, null);
  assert.equal(next.pushed, true);
  assert.equal(mustRun('git', '--git-dir', o.gitDir, 'rev-parse', 'HEAD~1').trim(), r.sha);
  assert.equal(bareRefSHA(bare, 'refs/heads/main').sha, next.sha);
});

test('after reaping the writer, clearing removes index locks of task-repo linked worktrees too', { timeout: 120_000 }, async (t) => {
  setIdentity(t);
  const { o, bare } = testOpts(t, 'wi_g3_worktree');
  mkBare(bare, false);
  await mkCapsule(o);
  mkTaskRepoWithWork(o.capsuleDir, 'demo', tempDir(t));
  const repo = path.join(o.capsuleDir, 'repos', 'demo');
  const wt = path.join(o.capsuleDir, 'worktrees', 'unit');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  mustRun('git', '-C', repo, 'worktree', 'add', '--quiet', '--detach', wt, 'HEAD');
  const wtLock = path.join(fs.readdirSync(path.join(repo, '.git', 'worktrees')).map(n => path.join(repo, '.git', 'worktrees', n, 'index.lock'))[0]!);
  const repoLock = path.join(repo, '.git', 'index.lock');
  fs.writeFileSync(repoLock, '');
  fs.writeFileSync(wtLock, '');
  assert.deepEqual(await clearIndexLocks(o.workItemID, o.gitDir, o.capsuleDir), [repoLock, wtLock]);
  assert.equal(fs.existsSync(repoLock), false);
  assert.equal(fs.existsSync(wtLock), false);
});
