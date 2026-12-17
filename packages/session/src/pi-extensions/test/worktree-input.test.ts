// carries: packages/session/src/pi-extensions/subagents/worktree.ts packages/session/src/pi-extensions/subagents/input.ts
// The isolation and input_files building blocks on their own, with temporary git repositories: refusals, location,
// branch, the child's cwd, change detection, the end-of-run cleanup and the owner's removal; input_files limits.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  MAX_INPUT_BYTES, inputLimits, loadInputFiles, parseInputFiles, withInputFiles,
} from '../subagents/input.ts';
import {
  WORKTREES_DIR, WorktreeRefused, changesSummary, createWorktree, finishWorktree, plausibleWorktree, registeredWorktree,
  registeredWorkspaces, removeWorktree, worktreeChanges,
} from '../subagents/worktree.ts';
import { gitIn, workstation } from './isolation-helpers.ts';

const AGENT = '0a1b2c3d-1111-4222-8333-944445555666';

test('a worktree is made beside the workspaces on a new branch from HEAD; the child cwd mirrors the parent cwd', async t => {
  const { root, repo, head } = await workstation(t);
  writeFileSync(join(repo, 'scratch.log'), 'untracked files do not block isolation\n');
  const info = await createWorktree({ cwd: join(repo, 'src'), agentId: AGENT, root });
  assert.equal(info.path, join(root, WORKTREES_DIR, 'repo-0a1b2c3d'));
  assert.equal(info.branch, 'polyforge/agent-0a1b2c3d');
  assert.equal(info.base, head);
  assert.equal(info.repo, repo);
  assert.equal(info.cwd, join(info.path, 'src'));
  assert.equal(readFileSync(join(info.cwd, 'a.txt'), 'utf8'), 'a\n');
  assert.equal(existsSync(join(info.path, 'scratch.log')), false, 'untracked files stay in the parent');
  assert.equal(gitIn(repo, 'rev-parse', 'polyforge/agent-0a1b2c3d'), head);
  assert.ok(await registeredWorktree(repo, info.path));
  assert.ok(plausibleWorktree(info, root));
  // The parent's checkout is untouched: same branch, nothing new tracked or untracked but its own log.
  assert.equal(gitIn(repo, 'status', '--porcelain'), '?? scratch.log');
  // A second agent whose short id collides gets the full id.
  const second = await createWorktree({ cwd: repo, agentId: `${AGENT.slice(0, 8)}-ffff-4fff-8fff-ffffffffffff`, root });
  assert.equal(second.branch, `polyforge/agent-${AGENT.slice(0, 8)}-ffff-4fff-8fff-ffffffffffff`);
  assert.notEqual(second.path, info.path);
});

test('isolation is refused clearly, with nothing written, when the checkout cannot be isolated', async t => {
  const { root, repo } = await workstation(t);
  const refused = async (cwd: string, pattern: RegExp, at = root) => {
    await assert.rejects(createWorktree({ cwd, agentId: AGENT, root: at }), (error: Error) => {
      assert.ok(error instanceof WorktreeRefused, error.message);
      assert.match(error.message, pattern);
      return true;
    });
  };
  const plain = join(root, 'ws', 'plain');
  mkdirSync(plain);
  await refused(plain, /not inside a git checkout.*without isolation/);
  const empty = join(root, 'ws', 'empty');
  mkdirSync(empty);
  gitIn(empty, 'init', '-q');
  await refused(empty, /has no commit yet/);
  writeFileSync(join(repo, 'README.md'), 'edited\n');
  await refused(repo, /uncommitted changes to tracked files \(README\.md\).*commit or stash/);
  gitIn(repo, 'add', 'README.md');
  await refused(repo, /uncommitted changes to tracked files \(README\.md\)/);
  gitIn(repo, 'reset', '-q', '--hard');
  writeFileSync(join(repo, '.git', 'MERGE_HEAD'), `${gitIn(repo, 'rev-parse', 'HEAD')}\n`);
  await refused(repo, /a merge is in progress/);
  gitIn(repo, 'merge', '--abort');
  mkdirSync(join(repo, 'build'));
  await refused(join(repo, 'build'), /build is not in the last commit/);
  // The root itself inside the repository, or a repository outside the root.
  await refused(repo, /holds the whole registered workspace/, join(repo, 'src'));
  const outside = realpathSync(await mkdtemp(join(tmpdir(), 'pf-isolation-other-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await refused(repo, /is outside the registered workspace/, outside);
  // Nothing was made by any refusal but the build folder's worktree, which was taken back.
  assert.equal(gitIn(repo, 'branch', '--list', 'polyforge/*'), '');
  assert.equal(gitIn(repo, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).length, 1);
  assert.deepEqual(registeredWorkspaces({ PF_STATION_WORKSPACES: JSON.stringify([root]) }), [root]);
  assert.throws(() => registeredWorkspaces({ PF_STATION_WORKSPACES: JSON.stringify([join(root, 'missing')]) }), WorktreeRefused);
  assert.throws(() => registeredWorkspaces({ PF_STATION_WORKSPACES: '[]' }), WorktreeRefused);
  assert.throws(() => registeredWorkspaces({}), WorktreeRefused);
});

test('a worktree lives in the registered workspace holding the repository', async t => {
  const { root, repo, head } = await workstation(t);
  const workspace = join(root, 'ws');
  const outside = realpathSync(await mkdtemp(join(tmpdir(), 'pf-isolation-other-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const info = await createWorktree({ cwd: repo, agentId: AGENT, workspaces: [outside, workspace] });
  assert.equal(info.path, join(workspace, WORKTREES_DIR, 'repo-0a1b2c3d'));
  assert.equal(gitIn(repo, 'rev-parse', info.branch), head);
  assert.ok(plausibleWorktree(info, workspace));
  assert.equal(plausibleWorktree(info, outside), false);
  await assert.rejects(createWorktree({ cwd: repo, agentId: AGENT, workspaces: [outside] }), /is outside the registered workspace/);
});

test('a run that changed nothing loses its worktree and branch; changes, untracked files or commits keep it', async t => {
  const { root, repo } = await workstation(t);
  const clean = await createWorktree({ cwd: repo, agentId: '11111111-0000-4000-8000-000000000000', root });
  assert.deepEqual(await finishWorktree(clean), { state: 'removed', changes: { commits: 0, dirty: 0, untracked: 0, files: 0, insertions: 0, deletions: 0, stat: '' } });
  assert.equal(existsSync(clean.path), false);
  assert.equal(gitIn(repo, 'branch', '--list', clean.branch), '');

  const edited = await createWorktree({ cwd: repo, agentId: '22222222-0000-4000-8000-000000000000', root });
  writeFileSync(join(edited.path, 'README.md'), 'child\nmore\n');
  writeFileSync(join(edited.path, 'new.txt'), 'new\n');
  const kept = await finishWorktree(edited);
  assert.equal(kept.state, 'kept');
  assert.deepEqual({ ...kept.changes, stat: undefined }, { commits: 0, dirty: 1, untracked: 1, files: 1, insertions: 2, deletions: 1, stat: undefined });
  assert.match(kept.changes!.stat, /README\.md \| 3 \+\+-/);
  assert.match(kept.changes!.stat, /untracked: new\.txt/);
  assert.equal(changesSummary(kept.changes!), '1 file changed, 2 insertions(+), 1 deletion(-); 1 untracked file');
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'parent\n', 'the parent checkout is untouched');
  assert.equal(gitIn(repo, 'status', '--porcelain'), '');

  const committed = await createWorktree({ cwd: repo, agentId: '33333333-0000-4000-8000-000000000000', root });
  writeFileSync(join(committed.path, 'c.txt'), 'c\n');
  gitIn(committed.path, 'add', 'c.txt');
  gitIn(committed.path, 'commit', '-qm', 'child commit');
  const changes = await worktreeChanges(committed);
  assert.equal(changes.commits, 1);
  assert.equal(changes.dirty, 0);
  assert.equal((await finishWorktree(committed)).state, 'kept');
});

test('the owner removes a kept worktree: its changes go, a branch with commits stays', async t => {
  const { root, repo } = await workstation(t);
  const dirty = await createWorktree({ cwd: repo, agentId: '44444444-0000-4000-8000-000000000000', root });
  writeFileSync(join(dirty.path, 'README.md'), 'child\n');
  assert.deepEqual(await removeWorktree(dirty), { branchDeleted: true, branchCommits: 0 });
  assert.equal(existsSync(dirty.path), false);
  assert.equal(gitIn(repo, 'branch', '--list', dirty.branch), '');

  const committed = await createWorktree({ cwd: repo, agentId: '55555555-0000-4000-8000-000000000000', root });
  writeFileSync(join(committed.path, 'c.txt'), 'c\n');
  gitIn(committed.path, 'add', 'c.txt');
  gitIn(committed.path, 'commit', '-qm', 'keep me');
  assert.deepEqual(await removeWorktree(committed), { branchDeleted: false, branchCommits: 1 });
  assert.equal(existsSync(committed.path), false);
  assert.match(gitIn(repo, 'log', '--oneline', '-1', committed.branch), /keep me/);
  // Removing again: the folder is gone, the branch with its commit stays.
  assert.deepEqual(await removeWorktree(committed), { branchDeleted: false, branchCommits: 1 });

  // A folder in the worktrees directory that git does not list is not touched.
  const stray = { ...committed, path: join(root, WORKTREES_DIR, 'stray') };
  mkdirSync(stray.path);
  await assert.rejects(removeWorktree(stray), /is not a worktree of/);
  assert.ok(existsSync(stray.path));
});

test('plausibleWorktree accepts only what createWorktree makes under the root', async t => {
  const { root, repo, head } = await workstation(t);
  const good = { repo, path: join(root, WORKTREES_DIR, 'repo-1'), branch: 'polyforge/agent-1', base: head, cwd: join(root, WORKTREES_DIR, 'repo-1', 'src') };
  assert.ok(plausibleWorktree(good, root));
  assert.equal(plausibleWorktree({ ...good, path: join(root, 'ws', 'repo') }, root), false);
  assert.equal(plausibleWorktree({ ...good, path: join(root, WORKTREES_DIR, 'a', 'b') }, root), false);
  assert.equal(plausibleWorktree({ ...good, path: join(root, WORKTREES_DIR, '..', 'x') }, root), false);
  assert.equal(plausibleWorktree({ ...good, branch: 'main' }, root), false);
  assert.equal(plausibleWorktree({ ...good, repo: '/etc' }, root), false);
  assert.equal(plausibleWorktree({ ...good, base: 'HEAD' }, root), false);
  assert.equal(plausibleWorktree({ ...good, cwd: '/tmp' }, root), false);
});

test('input_files: relative to the cwd, regular UTF-8 files only, at most 8 and 512 KiB (less for a small window)', async t => {
  const cwd = realpathSync(await mkdtemp(join(tmpdir(), 'pf-input-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'docs'));
  writeFileSync(join(cwd, 'docs', 'spec.md'), '# Spec\nè\n');
  writeFileSync(join(cwd, 'notes.txt'), 'notes');
  writeFileSync(join(cwd, 'blob.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]));
  writeFileSync(join(cwd, 'nul.txt'), 'a\0b');
  const outside = realpathSync(await mkdtemp(join(tmpdir(), 'pf-input-out-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.txt'), 'secret');
  symlinkSync(join(outside, 'secret.txt'), join(cwd, 'link.txt'));
  symlinkSync(join(cwd, 'notes.txt'), join(cwd, 'inner-link.txt'));

  const files = loadInputFiles(cwd, ['docs/spec.md', `${cwd}/notes.txt`, './docs/spec.md', 'inner-link.txt']);
  assert.deepEqual(files, [{ path: 'docs/spec.md', content: '# Spec\nè\n' }, { path: 'notes.txt', content: 'notes' }]);
  assert.equal(withInputFiles('Do it.', files),
    'The parent session attached these files (from its directory) for you:\n<documents>\n<document path="docs/spec.md">\n# Spec\nè\n\n</document>\n\n<document path="notes.txt">\nnotes\n</document>\n</documents>\n\nDo it.');
  assert.equal(withInputFiles('Do it.', []), 'Do it.');

  assert.throws(() => loadInputFiles(cwd, ['../x']), /does not exist|outside/);
  assert.throws(() => loadInputFiles(cwd, [join(outside, 'secret.txt')]), /outside the session's directory/);
  assert.throws(() => loadInputFiles(cwd, ['link.txt']), /outside the session's directory: link\.txt/);
  assert.throws(() => loadInputFiles(cwd, ['docs']), /not a regular file: docs/);
  assert.throws(() => loadInputFiles(cwd, ['missing.md']), /does not exist: missing\.md/);
  assert.throws(() => loadInputFiles(cwd, ['blob.bin']), /binary files are refused\): blob\.bin/);
  assert.throws(() => loadInputFiles(cwd, ['nul.txt']), /binary files are refused\): nul\.txt/);
  writeFileSync(join(cwd, 'big.txt'), 'x'.repeat(MAX_INPUT_BYTES - 4));
  assert.throws(() => loadInputFiles(cwd, ['big.txt', 'notes.txt']), /exceed the 512 KiB total limit/);
  const small = inputLimits({ provider: 'p', id: 'm', contextWindow: 8_000 });
  assert.deepEqual(small, { maxBytes: 3_200, model: 'p/m' });
  assert.deepEqual(inputLimits({ provider: 'p', id: 'm', contextWindow: 2_000_000 }), {});
  assert.deepEqual(inputLimits(undefined), {});
  assert.throws(() => loadInputFiles(cwd, ['big.txt'], small), /3 KiB total limit for p\/m, about a tenth of its context window/);

  assert.equal(parseInputFiles(undefined), undefined);
  assert.equal(parseInputFiles([]), undefined);
  assert.deepEqual(parseInputFiles([' a.md ']), ['a.md']);
  assert.throws(() => parseInputFiles('a.md'), /list of file paths/);
  assert.throws(() => parseInputFiles([1]), /list of file paths/);
  assert.throws(() => parseInputFiles(['']), /non-empty/);
  assert.throws(() => parseInputFiles(Array.from({ length: 9 }, (_, index) => `${index}.md`)), /at most 8 files/);
});
