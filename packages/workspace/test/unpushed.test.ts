import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { removeRepos, unpushedWork } from '../src/index.ts';
import { tempDir } from './temporary.ts';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd, encoding: 'utf8', stdio: 'pipe' });
}
const read = async (dir: string, ...args: string[]) => git(dir, ...args);
function commit(dir: string, name: string) {
  writeFileSync(join(dir, name), name);
  git(dir, 'add', name);
  git(dir, 'commit', '-qm', name);
}

/** A workspace with a pushed `.repo/demo`, and a ticket's capsule with its own clone of the same remote. */
function fixture() {
  const ws = tempDir();
  const remote = join(ws, 'remote.git'), upstream = join(ws, '.repo', 'demo');
  const capsule = join(ws, 'capsules', 'demo-1'), repos = join(capsule, 'repos'), clone = join(repos, 'demo');
  git(ws, 'init', '-q', '--bare', '-b', 'main', remote);
  git(ws, 'clone', '-q', remote, upstream);
  commit(upstream, 'base');
  git(upstream, 'push', '-q', 'origin', 'HEAD:main');
  mkdirSync(repos, { recursive: true });
  git(ws, 'clone', '-q', remote, clone);
  return { ws, upstream, capsule, repos, clone, reason: () => unpushedWork(capsule, read) };
}

test('a clone whose every commit is on a remote branch holds nothing', async () => {
  const { capsule, reason } = fixture();
  assert.equal(await reason(), '');
  rmSync(join(capsule, 'repos'), { recursive: true });
  assert.equal(await reason(), '');
});

test('a tag outside every branch is not unpushed work', async () => {
  const { clone, reason } = fixture();
  git(clone, 'switch', '-q', '-c', 'released');
  commit(clone, 'release');
  git(clone, 'tag', 'v0.0.1');
  git(clone, 'switch', '-q', 'main');
  git(clone, 'branch', '-qD', 'released');
  assert.equal(await reason(), '');
});

test('an uncommitted file, an unpushed commit and a stash each keep the clone', async () => {
  const dirty = fixture();
  writeFileSync(join(dirty.clone, 'draft'), 'x');
  assert.equal(await dirty.reason(), 'demo: uncommitted changes');
  const ahead = fixture();
  commit(ahead.clone, 'work');
  assert.equal(await ahead.reason(), 'demo: commits on no remote-tracking ref');
  const stashed = fixture();
  writeFileSync(join(stashed.clone, 'base'), 'changed');
  git(stashed.clone, 'stash', '-q');
  assert.equal(await stashed.reason(), 'demo: commits on no remote-tracking ref');
});

test("the user's git settings cannot hide uncommitted changes", async () => {
  const { ws, upstream, clone, reason } = fixture();
  const linked = join(ws, '.polyforge-worktrees', 'agent');
  git(clone, 'worktree', 'add', '-q', '--detach', linked);
  git(clone, 'config', 'status.showUntrackedFiles', 'no');
  writeFileSync(join(linked, 'draft'), 'x');
  assert.equal(await reason(), `demo: uncommitted changes in ${linked}`);
  writeFileSync(join(clone, 'draft'), 'x');
  assert.equal(await reason(), 'demo: uncommitted changes');
  rmSync(join(clone, 'draft'));
  rmSync(join(linked, 'draft'));
  git(upstream, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', join(ws, 'remote.git'), 'sub');
  git(upstream, 'commit', '-qm', 'sub');
  git(upstream, 'push', '-q', 'origin', 'HEAD:main');
  git(clone, 'pull', '-q');
  git(clone, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init');
  git(clone, 'config', 'submodule.sub.ignore', 'all');
  assert.equal(await reason(), '');
  writeFileSync(join(clone, 'sub', 'base'), 'changed');
  assert.equal(await reason(), 'demo: uncommitted changes');
});

test('a linked worktree with changes keeps the clone', async () => {
  const { ws, clone, reason } = fixture();
  const linked = join(ws, '.polyforge-worktrees', 'agent');
  git(clone, 'worktree', 'add', '-q', '--detach', linked);
  assert.equal(await reason(), '');
  writeFileSync(join(linked, 'draft'), 'x');
  assert.equal(await reason(), `demo: uncommitted changes in ${linked}`);
  rmSync(linked, { recursive: true });
  assert.equal(await reason(), '', 'a worktree whose directory is gone has nothing to lose');
});

test('commits the workspace clone has seen on a remote branch are not unpushed work', async () => {
  const { upstream, clone, reason } = fixture();
  commit(clone, 'work');
  git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/ticket');
  git(clone, 'update-ref', '-d', 'refs/remotes/origin/ticket');
  assert.equal(await reason(), 'demo: commits on no remote-tracking ref');
  git(upstream, 'fetch', '-q');
  assert.equal(await reason(), '');
});

test('a removal cut short leaves only dot names, which are no work, and the next one finishes it', async () => {
  const { capsule, repos, reason } = fixture();
  const cut = join(repos, '.demo.removed');
  mkdirSync(join(repos, '.other.removed'));
  git(repos, 'clone', '-q', 'demo', cut);
  writeFileSync(join(cut, 'draft'), 'x');
  rmSync(join(repos, 'demo'), { recursive: true });
  assert.deepEqual(readdirSync(repos).sort(), ['.demo.removed', '.other.removed']);
  assert.equal(await reason(), '');
  await removeRepos(capsule);
  assert.equal(existsSync(repos), false);
  await removeRepos(capsule);
});

test('a removal takes the clones and nothing beside them', async () => {
  const { capsule } = fixture();
  writeFileSync(join(capsule, 'ledger.jsonl'), '{}\n');
  await removeRepos(capsule);
  assert.deepEqual(readdirSync(capsule), ['ledger.jsonl']);
});
