// The capsule tree hash (polyforge#286 dev.29 D2a). A port of treehash_test.go's TestCapsuleTreeHash (its subtests
// as steps), and the cross-implementation check: every tree the subtests build was hashed by the Go driver too
// (dev.28's TestD2aTreeHashProbe, internal/polyforge/driver/d2a_vectors_test.go) and the hashes must be equal. Go's
// hashes are frozen in conformance/tables/d2a-treehash-vectors.json; the trees' commit dates are pinned, so each
// tree (and its HEAD) is the one Go hashed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { capsuleTreeHash, repoGit } from '../../src/driver/state/index.ts';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

async function gitIn(dir: string, ...args: string[]): Promise<string> {
  return repoGit(dir, ...args);
}

async function initRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await gitIn(dir, 'init', '-q');
  await gitIn(dir, 'config', 'user.email', 't@example.com');
  await gitIn(dir, 'config', 'user.name', 't');
}

/** The commits' dates are pinned, so a tree's HEAD — and its hash — is the same every run (the frozen Go hashes). */
const pinnedDates = { GIT_AUTHOR_DATE: '2026-12-04T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-04T00:00:00Z' };

async function commit(dir: string, msg: string): Promise<void> {
  await gitIn(dir, 'add', '-A');
  execFileSync('git', ['-C', dir, 'commit', '--no-gpg-sign', '-q', '-m', msg], { env: { ...process.env, ...pinnedDates }, stdio: 'ignore' });
}

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function hashNow(root: string): Promise<string> {
  const h = await capsuleTreeHash(root);
  assert.notEqual(h, '', `capsuleTreeHash(${root}) returned an empty hash`);
  return h;
}

/** Go: newTreeHashCapsule — a capsule (artifacts/seed.txt) with one task repo app (tracked.txt, node_modules ignored). */
async function newCapsule(base: string, name: string): Promise<{ root: string; repo: string }> {
  const root = join(base, name);
  await initRepo(root);
  await put(join(root, '.gitignore'), capsule.GitignoreContent);
  await put(join(root, capsule.DirArtifacts, 'seed.txt'), 'seed\n');
  await commit(root, 'capsule init');
  const repo = join(root, capsule.DirRepos, 'app');
  await initRepo(repo);
  await put(join(repo, '.gitignore'), 'node_modules/\n');
  await put(join(repo, 'tracked.txt'), 'one\n');
  await commit(repo, 'one');
  return { root, repo };
}

/** Every tree a subtest left (recorded after its last change), with the TS hash ("ERR" when it rejected): the Go probe hashes them again. */
const seen: { root: string; hash: string }[] = [];

async function record(root: string): Promise<string> {
  let h: string;
  try {
    h = await capsuleTreeHash(root);
  } catch {
    h = 'ERR';
  }
  seen.push({ root, hash: h });
  return h;
}

test('TestCapsuleTreeHash', { timeout: 300_000 }, async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'd2a-treehash-'));
  try {
    await t.test('deterministic', async () => {
      const { root } = await newCapsule(base, 'deterministic');
      assert.equal(await hashNow(root), await hashNow(root));
      await record(root);
    });
    await t.test('second commit changes the hash', async () => {
      const { root, repo } = await newCapsule(base, 'second-commit');
      const before = await hashNow(root);
      await put(join(repo, 'tracked.txt'), 'two\n');
      await commit(repo, 'two');
      assert.notEqual(await hashNow(root), before);
    });
    await t.test('uncommitted tracked edit changes the hash', async () => {
      const { root, repo } = await newCapsule(base, 'dirty');
      const before = await hashNow(root);
      await put(join(repo, 'tracked.txt'), 'dirty\n');
      assert.notEqual(await hashNow(root), before);
      await record(root);
    });
    await t.test('staged addition changes the hash', async () => {
      const { root, repo } = await newCapsule(base, 'staged');
      const before = await hashNow(root);
      await put(join(repo, 'staged.txt'), 'new\n');
      await gitIn(repo, 'add', 'staged.txt');
      assert.notEqual(await hashNow(root), before);
      await record(root);
    });
    await t.test('non-ignored untracked file changes the hash', async () => {
      const { root, repo } = await newCapsule(base, 'untracked');
      const before = await hashNow(root);
      await put(join(repo, 'untracked.txt'), 'new\n');
      assert.notEqual(await hashNow(root), before);
      await record(root);
    });
    await t.test('a symlink is hashed by its target string, not followed', async () => {
      const { root, repo } = await newCapsule(base, 'symlink');
      const link = join(repo, 'link.txt');
      await symlink('/nonexistent/one', link);
      const before = await hashNow(root);
      assert.equal(await hashNow(root), before);
      await unlink(link);
      await symlink('/nonexistent/two', link);
      assert.notEqual(await hashNow(root), before);
      await record(root);
    });
    await t.test('a symlink to a non-regular file does not hang', async () => {
      if (!existsSync('/dev/zero')) return; // Go: t.Skip
      const { root, repo } = await newCapsule(base, 'zero');
      await symlink('/dev/zero', join(repo, 'zero.txt'));
      assert.equal(await hashNow(root), await hashNow(root));
      await record(root);
    });
    await t.test('a tracked deletion changes the hash', async () => {
      const { root, repo } = await newCapsule(base, 'deleted');
      const before = await hashNow(root);
      await unlink(join(repo, 'tracked.txt'));
      assert.notEqual(await hashNow(root), before);
      await record(root);
    });
    await t.test('ignored files do not change the hash', async () => {
      const { root, repo } = await newCapsule(base, 'ignored');
      const before = await hashNow(root);
      await put(join(repo, 'node_modules', 'pkg', 'index.js'), 'half installed\n');
      assert.equal(await hashNow(root), before);
    });
    await t.test('driver-owned state does not change the hash', async () => {
      const { root } = await newCapsule(base, 'driver-state');
      const before = await hashNow(root);
      await put(join(root, capsule.DirRuntimeState, 'execution.json'), '{}');
      await put(join(root, capsule.DirSession, 'session-1.jsonl'), '{}\n');
      assert.equal(await hashNow(root), before);
    });
    await t.test('an artifacts change changes the hash', async () => {
      const { root } = await newCapsule(base, 'artifacts');
      const before = await hashNow(root);
      await put(join(root, capsule.DirArtifacts, 'plan.md'), '# plan\n');
      assert.notEqual(await hashNow(root), before);
      await record(root);
    });
    await t.test('a release tree does not change the hash', async () => {
      const { root } = await newCapsule(base, 'release');
      const before = await hashNow(root);
      await put(join(root, capsule.DirArtifacts, 'release-1', 'bin', 'pf'), 'binary\n');
      assert.equal(await hashNow(root), before);
    });
    await t.test('a non-git capsule returns an error', async () => {
      const root = join(base, 'non-git');
      await mkdir(join(root, capsule.DirRepos, 'app'), { recursive: true });
      await assert.rejects(capsuleTreeHash(root), 'a non-git task repo must reject (the no-hash contract)');
      await record(root);
    });
    await t.test('a capsule with no task repos hashes its artifacts', async () => {
      const root = join(base, 'repo-less');
      await initRepo(root);
      await put(join(root, '.gitignore'), capsule.GitignoreContent);
      await put(join(root, capsule.DirArtifacts, 'seed.txt'), 'seed\n');
      await commit(root, 'capsule init');
      const before = await hashNow(root);
      await put(join(root, capsule.DirArtifacts, 'plan.md'), '# plan\n');
      assert.notEqual(await hashNow(root), before);
      await record(root);
    });

    await t.test('the Go driver hashed every tree alike', async () => {
      const table = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'd2a-treehash-vectors.json'), 'utf8')) as { trees: { tree: string; hash: string }[] };
      assert.deepEqual(seen.map((s) => s.root.slice(base.length + 1)), table.trees.map((x) => x.tree), 'the trees Go hashed');
      seen.forEach((s, i) => assert.equal(s.hash, table.trees[i]!.hash, `${s.root}: TS ${s.hash} vs Go ${table.trees[i]!.hash}`));
      assert.ok(seen.length >= 9);
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
