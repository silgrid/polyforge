import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { createRepo } from '../lib/repo.mjs';
import { localForge } from '../lib/forge.mjs';

test('two local heads race; a moved base must be synced, a recovered merge is discoverable', async t => {
  const fixture = createRepo();
  t.after(fixture.remove);
  const { env, repo } = fixture;
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const forge = localForge(fixture);
  function work(wi) {
    const dir = join(env.HOME, wi);
    git(repo, 'clone', '-q', repo, dir);
    const base = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'switch', '-qc', wi);
    git(dir, 'commit', '-qm', wi, '--allow-empty');
    return { wi, repo: { dir, branch: wi }, base, head: git(dir, 'rev-parse', 'HEAD') };
  }
  const [a, b] = ['W1', 'W2'].map(work);
  await Promise.all([forge.publish(a), forge.publish(b)]);
  const { commit } = await forge.merge(a);
  assert.equal(git(repo, 'rev-parse', 'HEAD^2'), a.head);
  assert.deepEqual(await forge.merge(b), { commit: null });
  assert.equal((await localForge(fixture).inspect(a)).merged, commit);
  git(b.repo.dir, 'fetch', '-q', 'origin', 'main');
  git(b.repo.dir, 'merge', '-q', '--no-edit', 'FETCH_HEAD');
  b.base = commit;
  b.head = git(b.repo.dir, 'rev-parse', 'HEAD');
  await forge.publish(b);
  await forge.merge(b);
  assert.equal(git(repo, 'rev-parse', 'HEAD^2'), b.head);
  assert.equal(git(repo, 'rev-list', '--first-parent', '--merges', '--count', 'main'), '2');
});
