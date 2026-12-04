// Gate G3 (polyforge#286 dev.29 D1f): a station killed with SIGKILL at each of the scene's crash points —
// quarantine.between and the graft's adopt.published, adopt.carriers, adopt.retired — leaves a state the next claim
// completes from, with the same result as an uninterrupted run, and a further claim changes nothing (idempotent).
// The kill is the real one: a child process runs the operation under PF_CRASH_AT and @polyforge/pf-core/crashpoint
// SIGKILLs it at the point.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareCapsule, quarantinedGitDirs, stageAdopt, sweepAdoptResidue } from '../../src/runtime/scene/index.ts';
import { claimScene, git, hubRef, makeHubRepo, newJob, newRuntime, tempDir } from './helpers.ts';
import { assertAdopted, claimJob, newItem, rig, storePath } from './adoptrig.ts';

const child = fileURLToPath(new URL('./crashchild.ts', import.meta.url));

/** crashAt runs the child operation with PF_CRASH_AT=point and asserts it died by SIGKILL. */
function crashAt(point: string, spec: Record<string, unknown>): void {
  const r = spawnSync(process.execPath, ['--conditions=source', child, JSON.stringify(spec)], {
    encoding: 'utf8', env: { ...process.env, PF_CRASH_AT: point }, timeout: 120_000,
  });
  assert.equal(r.signal, 'SIGKILL', `the child must die at ${point}: status ${r.status} ${r.stdout}${r.stderr}`);
  assert.ok(!r.stdout.includes('completed'), 'nothing after the crash point ran');
}

test('G3 quarantine.between: a quarantine killed between its two moves is completed by the next claim, never split', { timeout: 120_000 }, async (t) => {
  const dir = tempDir(t);
  const hubRepo = makeHubRepo(path.join(dir, 'remotes', 'wi_q.git'));
  const seed = path.join(dir, 'seed');
  git(dir, 'init', '-q', '-b', 'main', seed);
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'step 1');
  git(seed, 'push', '-q', hubRepo, 'main');
  const { r } = newRuntime(dir);
  const j = newJob(dir, 'wi_q');
  j.git.remoteURL = hubRepo;
  await prepareCapsule(r, null, j);
  fs.writeFileSync(path.join(j.capsuleDir, 'scene.txt'), 'the first scene\n');
  const head = git(j.capsuleDir, 'rev-parse', 'HEAD').trim();

  crashAt('quarantine.between', { op: 'quarantine', capsuleDir: j.capsuleDir, gitDir: j.git.gitDir });
  // the cut state: the git-dir moved, the worktree (its pointer following it) not yet
  assert.ok(!fs.existsSync(j.git.gitDir), 'the git-dir moved first');
  const [movedGit] = await quarantinedGitDirs(j.git.gitDir);
  assert.ok(movedGit, 'one quarantined git-dir');
  assert.equal(fs.readFileSync(path.join(j.capsuleDir, '.git'), 'utf8'), 'gitdir: ' + movedGit + '\n', 'the pointer names the moved git-dir');

  // the next claim's prepareCapsule completes the move and clones fresh
  await prepareCapsule(r, null, j);
  assert.equal(git(j.capsuleDir, 'rev-parse', 'HEAD').trim(), head, 'a fresh clone at the hub head');
  assert.ok(!fs.existsSync(path.join(j.capsuleDir, 'scene.txt')), 'never the old scene reused');
  const olds = fs.readdirSync(path.dirname(j.capsuleDir)).filter((n) => n.startsWith('wi_q.quarantined.'));
  assert.equal(olds.length, 1, `one quarantined worktree: ${olds.join(', ')}`);
  const oldScene = path.join(path.dirname(j.capsuleDir), olds[0]!);
  assert.equal(fs.readFileSync(path.join(oldScene, 'scene.txt'), 'utf8'), 'the first scene\n', 'the bytes survive');
  assert.equal(git(oldScene, 'rev-parse', 'HEAD').trim(), head, 'the quarantined scene is whole (its pointer names its own git-dir)');
  assert.equal(fs.readFileSync(path.join(j.capsuleDir, '.git'), 'utf8').trim(), 'gitdir: ' + j.git.gitDir);

  // idempotent: another claim quarantines the fresh scene as one unit and clones again
  await prepareCapsule(r, null, j);
  assert.equal(git(j.capsuleDir, 'rev-parse', 'HEAD').trim(), head);
  assert.equal((await quarantinedGitDirs(j.git.gitDir)).length, 2);
  for (const n of fs.readdirSync(path.dirname(j.capsuleDir)).filter((x) => x.startsWith('wi_q.quarantined.'))) {
    assert.equal(git(path.join(path.dirname(j.capsuleDir), n), 'rev-parse', 'HEAD').trim(), head, `${n} stays whole`);
  }
});

for (const point of ['adopt.published', 'adopt.carriers', 'adopt.retired']) {
  test(`G3 ${point}: a graft killed there is finished by the next claim, with Go's result`, { timeout: 300_000 }, async (t) => {
    const g = await rig(t);
    await stageAdopt(g.r, g.host, null, newItem(g.ex), g.ex.bundle);
    const j = claimJob(g);
    crashAt(point, {
      op: 'claim', dir: path.join(g.dir, 'child'), wi: g.ex.new, capsuleDir: j.capsuleDir, gitDir: j.git.gitDir,
      remote: g.hubRepo, bundle: g.ex.lane, workflowsDir: g.ex.lanes, dataDir: g.r.cfg.dataDir,
    });
    // the cut state
    const adoptRoot = path.dirname(storePath(g));
    assert.ok(hubRef(g.hubRepo, 'refs/heads/main') !== '', 'the chain was published before every crash point');
    const carried = hubRef(g.hubRepo, 'refs/pf-task/' + g.ex.repo);
    assert.equal(carried, point === 'adopt.published' ? '' : g.ex.task_head, 'the carriers land between published and carriers');
    assert.equal(fs.existsSync(storePath(g)), point !== 'adopt.retired', 'the store leaves its path at retired');
    if (point === 'adopt.retired') {
      assert.ok(fs.readdirSync(adoptRoot).some((n) => n.startsWith('.done-')), 'the retired store waits for the sweep');
    }
    // the station restarts: the startup sweep, then the next claim of the work item
    await sweepAdoptResidue(g.r.cfg.dataDir!);
    await claimScene(g.r, g.host, j);
    assertAdopted(g, j);
    assert.deepEqual(fs.readdirSync(adoptRoot), [], 'nothing left in the adopt dir');
    const main = hubRef(g.hubRepo, 'refs/heads/main');
    // idempotent: a further claim changes nothing at the hub
    await claimScene(g.r, g.host, j);
    assertAdopted(g, j);
    assert.equal(hubRef(g.hubRepo, 'refs/heads/main'), main);
    assert.equal(g.events.length, point === 'adopt.retired' ? 0 : 1, 'capsule_adopted is recorded by the claim that finished the adoption');
  });
}
