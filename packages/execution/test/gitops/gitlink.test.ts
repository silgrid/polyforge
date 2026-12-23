// The LOCAL gitlink precheck (V8 repair) — an embedded git repository
// (nested .git) staged by `git add -A` must be refused with the typed GIT-412
// LOCAL_GITLINK_DETECTED error BEFORE any commit is created, so the poison
// never enters local history. The refusal must name the polluted path,
// leave no commit, and the documented cleanup must genuinely unblock the next
// commitPush.

import { mkBare, mkCapsule, mustRun, run, setIdentity, tempDir, testOpts, writeDirty } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PfError } from '@polyforge/kernel';
import { MaxBlobBytes } from '../../src/gitops/layout.ts';
import { ERROR_CODES } from '../../../contract/index.ts';
import { commitPush, isLocalGitlink } from '../../src/gitops/index.ts';
import { refuseGitlink } from '../../src/gitops/gitops.ts';

/**
 * mkEmbedded lays a real nested git repository with one commit under the
 * capsule (the poison shape: a directory whose .git makes `git add -A`
 * stage a mode-160000 gitlink entry).
 */
function mkEmbedded(capsuleDir: string, name: string): string {
  const dir = path.join(capsuleDir, name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  for (const args of [
    ['git', '-C', dir, 'init', '-q', '-b', 'main', '.'],
    ['git', '-C', dir, 'config', 'user.email', 'embedded@invalid'],
    ['git', '-C', dir, 'config', 'user.name', 'embedded'],
  ]) {
    const r = run(...args);
    if (!r.ok) assert.fail(`git ${JSON.stringify(args)}: ${r.out}`);
  }
  fs.writeFileSync(path.join(dir, 'inner.txt'), 'inner\n', { mode: 0o644 });
  let r = run('git', '-C', dir, 'add', '-A');
  if (!r.ok) assert.fail(`git add (embedded): ${r.out}`);
  r = run('git', '-C', dir, 'commit', '-q', '-m', 'embedded history');
  if (!r.ok) assert.fail(`git commit (embedded): ${r.out}`);
  return dir;
}

/** asAPIError is Go's err.(*api.Error): the error itself, not its cause chain. */
function asAPIError(err: unknown): PfError | null {
  return err instanceof PfError ? err : null;
}

test('TestCommitPushRefusesLocalGitlinkNoCommit', { timeout: 120_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_gitlink');
  const bare = mkBare(barePath, true);
  await mkCapsule(o);

  // A healthy chain first: one ordinary commit must land.
  writeDirty(o, 'clean.txt', 'one\n');
  {
    const r = await commitPush(null, o, 'observe: execution v1');
    if (r.err || !r.pushed) assert.fail(`healthy commitPush: pushed=${r.pushed} err=${r.err?.message}`);
  }

  // The poison: an embedded repo plus more ordinary work in the tree.
  mkEmbedded(o.capsuleDir, 'poison');
  writeDirty(o, 'more.txt', 'two\n');
  const { sha, pushed, err } = await commitPush(null, o, 'observe: execution v2');
  if (err === null) assert.fail('commitPush over an embedded repository must be refused');
  assert.ok(!pushed, 'a refused commitPush must not report a push');
  assert.equal(sha, '', `a refused commitPush must not answer a commit SHA (got ${JSON.stringify(sha)})`);
  assert.ok(isLocalGitlink(err), `error must be the typed local gitlink refusal, got: ${err.message}`);
  const ae = asAPIError(err);
  assert.ok(ae !== null && ae.code === ERROR_CODES.ErrGitGitlink, `error must carry code ${ERROR_CODES.ErrGitGitlink}, got: ${String(ae?.code)}`);
  assert.ok(
    err.message.includes('LOCAL_GITLINK_DETECTED') && err.message.includes('poison'),
    `refusal must name the sentinel and the polluted path: ${err.message}`,
  );
  assert.ok(err.message.includes('git rm --cached'), `refusal must carry the cleanup recipe: ${err.message}`);

  // THE key assertion: no commit was created — the poison never entered
  // local history (rev-list count still 1, and the bare repo still holds
  // exactly the first commit).
  let r = run('git', '--git-dir', o.gitDir, 'rev-list', '--count', 'HEAD');
  if (!r.ok) assert.fail(`rev-list: ${r.out}`);
  assert.equal(r.out.trim(), '1', `local history must hold exactly the pre-poison commit, got ${r.out.trim()} commits`);
  assert.equal(bare.pushesSeen().length, 1, 'bare repo must have seen exactly the healthy push');
  // The staged index must not linger poisoned (best-effort reset ran).
  r = run('git', '--git-dir', o.gitDir, 'ls-files', '--stage');
  assert.ok(!r.out.includes('160000'), `index must not retain the gitlink after the refusal:\n${r.out}`);

  // The documented cleanup genuinely unblocks the chain: delete the nested
  // .git, and the next commitPush commits the very same tree as ordinary
  // files.
  fs.rmSync(path.join(o.capsuleDir, 'poison', '.git'), { recursive: true, force: true });
  const r2 = await commitPush(null, o, 'observe: execution v2 (cleaned)');
  if (r2.err || !r2.pushed) assert.fail(`commitPush after cleanup: pushed=${r2.pushed} err=${r2.err?.message}`);
  assert.notEqual(r2.sha, '', 'cleaned commitPush must answer its SHA');
  // The landing commit's tree must contain the former poison as PLAIN
  // files, no gitlink.
  r = run('git', '--git-dir', o.gitDir, 'ls-tree', '-r', r2.sha);
  assert.ok(!r.out.includes('160000'), `cleaned commit must not contain a gitlink:\n${r.out}`);
  assert.ok(r.out.includes('poison/inner.txt'), `cleaned commit must carry the former embedded files as plain blobs:\n${r.out}`);
});

test('TestCommitPushRefusesUnbornEmbeddedRepo', { timeout: 120_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_gitlink_unborn');
  const bare = mkBare(barePath, true);
  await mkCapsule(o);

  // An embedded repo with NO commit checked out fails at `git add -A`
  // itself — the same poison shape one step earlier. It must surface as the
  // same typed refusal, not a bare git error.
  const dir = path.join(o.capsuleDir, 'poison2');
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const ri = run('git', 'init', '-q', '-b', 'main', dir);
  if (!ri.ok) assert.fail(`git init (embedded): ${ri.out}`);
  writeDirty(o, 'clean.txt', 'one\n');
  const { pushed, err } = await commitPush(null, o, 'observe: execution v1');
  if (err === null || pushed) assert.fail(`commitPush over an unborn embedded repo must be refused (err=${err?.message} pushed=${pushed})`);
  assert.ok(isLocalGitlink(err), `error must be the typed local gitlink refusal, got: ${err.message}`);
  assert.ok(err.message.includes('`git rm --cached poison2`'), `the refusal must name the embedded repository in its cleanup recipe: ${err.message}`);
  // Still no commit in local history (unborn HEAD: rev-parse fails, which
  // is itself the proof nothing was committed).
  assert.ok(!run('git', '--git-dir', o.gitDir, 'rev-parse', '--verify', '-q', 'HEAD').ok, 'no commit may exist after the refusal (HEAD must be unborn)');
  assert.equal(bare.pushesSeen().length, 0, 'bare repo must have seen no push');

  // Cleanup unblocks here too.
  fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true });
  const r2 = await commitPush(null, o, 'observe: execution v1 (cleaned)');
  if (r2.err || !r2.pushed) assert.fail(`commitPush after cleanup: pushed=${r2.pushed} err=${r2.err?.message}`);
});

test('TestCommitPushSkipsScratchRepoCopies', { timeout: 120_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_scratch_repos');
  const bare = mkBare(barePath, true);
  await mkCapsule(o);
  const scratch = path.join(o.capsuleDir, 'scratch', 'sessions', 'review [x]');
  for (const name of ['empty-a', 'empty [b]']) {
    const dir = path.join(scratch, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    const r = run('git', 'init', '-q', '-b', 'main', dir);
    if (!r.ok) assert.fail(`git init (scratch): ${r.out}`);
  }
  mkEmbedded(scratch, 'committed');
  writeDirty(o, 'clean.txt', 'one\n');
  const first = await commitPush(null, o, 'observe: v1');
  if (first.err || !first.pushed) assert.fail(`commitPush over scratch repos: pushed=${first.pushed} err=${first.err?.message}`);
  assert.equal(bare.pushesSeen().length, 1, 'one push must carry the scratch-free commit');
  const tree = run('git', '--git-dir', o.gitDir, 'ls-tree', '-r', first.sha);
  assert.ok(tree.ok && !tree.out.includes('160000') && tree.out.includes('clean.txt'), `commit must hold plain files only:\n${tree.out}`);
  for (const p of ['empty-a/.git', 'empty [b]/.git', 'committed/.git', 'committed/inner.txt']) {
    assert.ok(fs.existsSync(path.join(scratch, p)), `scratch repo must stay untouched: ${p}`);
  }

  // A fresh scratch repo and an outside one in the same commit: only the outside path is refused.
  const late = path.join(o.capsuleDir, 'scratch', 'sessions', 'late');
  fs.mkdirSync(late, { recursive: true, mode: 0o755 });
  const ri = run('git', 'init', '-q', '-b', 'main', late);
  if (!ri.ok) assert.fail(`git init (late): ${ri.out}`);
  mkEmbedded(o.capsuleDir, 'outside');
  writeDirty(o, 'more.txt', 'two\n');
  const second = await commitPush(null, o, 'observe: v2');
  assert.ok(second.err !== null && !second.pushed && isLocalGitlink(second.err), `outside repo must be refused: ${second.err?.message}`);
  assert.ok(second.err!.message.includes('outside') && !second.err!.message.includes('late'), `refusal must name only the outside path: ${second.err!.message}`);
  assert.ok(fs.existsSync(path.join(late, '.git')), 'the excluded scratch repo must stay untouched');
});

test('TestCommitPushSkipsScratchRepoOnlyChange', { timeout: 120_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_scratch_only');
  const bare = mkBare(barePath, true);
  await mkCapsule(o);
  writeDirty(o, 'clean.txt', 'one\n');
  const first = await commitPush(null, o, 'observe: v1');
  if (first.err || !first.pushed) assert.fail(`initial commitPush: pushed=${first.pushed} err=${first.err?.message}`);
  const head = first.sha;
  mkEmbedded(path.join(o.capsuleDir, 'scratch'), 'only');
  let r = await commitPush(null, o, 'observe: v2');
  assert.ok(r.err === null && r.pushed && r.sha === head, `committed scratch copy only: pushed=${r.pushed} sha=${r.sha} err=${r.err?.message}`);
  const empty = path.join(o.capsuleDir, 'scratch', 'empty');
  fs.mkdirSync(empty, { recursive: true, mode: 0o755 });
  const ri = run('git', 'init', '-q', '-b', 'main', empty);
  if (!ri.ok) assert.fail(`git init (empty): ${ri.out}`);
  r = await commitPush(null, o, 'observe: v3');
  assert.ok(r.err === null && r.pushed && r.sha === head, `unborn scratch copy only: pushed=${r.pushed} sha=${r.sha} err=${r.err?.message}`);
  assert.equal(mustRun('git', '--git-dir', o.gitDir, 'rev-parse', 'HEAD').trim(), head, 'HEAD must stay at the first commit');
  assert.equal(bare.commits(), 1, 'bare repo must still hold only the first commit');
});

test('TestCommitPushKeepsOversizeFileOutWithScratchCopy', { timeout: 120_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_scratch_oversize');
  mkBare(barePath, true);
  await mkCapsule(o);
  writeDirty(o, 'big.bin', 'small\n');
  const first = await commitPush(null, o, 'observe: v1');
  if (first.err || !first.pushed) assert.fail(`initial commitPush: pushed=${first.pushed} err=${first.err?.message}`);
  fs.writeFileSync(path.join(o.capsuleDir, 'big.bin'), Buffer.alloc(MaxBlobBytes + 1, 1), { mode: 0o644 });
  mkEmbedded(path.join(o.capsuleDir, 'scratch'), 'copy');
  const r = await commitPush(null, o, 'observe: v2');
  if (r.err || !r.pushed) assert.fail(`commitPush with oversize + scratch copy: pushed=${r.pushed} err=${r.err?.message}`);
  const tree = mustRun('git', '--git-dir', o.gitDir, 'ls-tree', '-r', '--name-only', r.sha);
  assert.ok(!tree.includes('big.bin') && !tree.includes('scratch/'), `commit must hold neither the oversize file nor the scratch copy:\n${tree}`);
});

test('TestIsLocalGitlinkRejectsLookalikes', { timeout: 10_000 }, () => {
  // A server-side pre-receive gitlink rejection arrives as an ordinary push
  // error (code GIT-500, detail quoting the hook's stderr) — it must NOT
  // classify as the local precheck refusal.
  const hook = new PfError(ERROR_CODES.ErrGitInternal, 'gitlink (mode 160000) in commit abc is not allowed');
  assert.ok(!isLocalGitlink(hook), 'a server-side hook rejection must not classify as local gitlink');
  const plain = new PfError(ERROR_CODES.ErrGitGitlink, 'some other gitlink context');
  assert.ok(!isLocalGitlink(plain), 'only the LOCAL_GITLINK_DETECTED sentinel classifies as local');
  assert.ok(!isLocalGitlink(null), 'nil never classifies');
});

// repo review 2026-10-16 B-25/V-13: a gitlink under repos/ means the capsule
// .gitignore lost its line; the refusal must point there and never tell
// anyone to delete a task repo's .git (its only history).
test('TestGitlinkRemedyNeverDeletesATaskRepo', { timeout: 30_000 }, async (t) => {
  const remedy = async (p: string): Promise<string> => (await refuseGitlink(null, tempDir(t), 'x', p)).message;
  const r = await remedy('repos/app');
  assert.ok(r.includes('/repos/') && r.includes('.gitignore') && r.includes('Do NOT delete'), `task-repo remedy = ${JSON.stringify(r)}`);
  assert.ok(!r.includes('git rm --cached') && !r.includes('delete its .git'), `task-repo remedy must not offer the destructive recipe: ${JSON.stringify(r)}`);
  const g = await remedy('poison');
  assert.ok(g.includes('git rm --cached') && g.includes('disposable'), `residue remedy = ${JSON.stringify(g)}`);
});
