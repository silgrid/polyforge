// Port of the quarantine-pairing and sealed-scene tests of internal/polyforge/runtime (polyforge#286 dev.29 D1f):
// crash_window_test.go (CR-6 quarantine pairing, CR-10 carrier blip) and blocked_seal_resume_test.go (the task
// repos of a blocked seal restored from the sealed scene on the sealing machine). Which quarantined generation is
// the sealed scene is verifySealedHead's choice (runtime.go, D1d); here the test names it on the job.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { asPfError } from '@polyforge/kernel';
import { CarrierAlerts, commitPush, pushTaskWIP, taskRefName, taskWIPRefName } from '../../src/gitops/index.ts';
import { materialize, prepareCapsule, quarantineCapsule, reposSeams } from '../../src/runtime/scene/index.ts';
import { restoreTaskRepoState } from '../../src/runtime/scene/repos.ts';
import type { JobCore } from '../../../pf-engine/src/runtime/state/index.ts';
import { claimScene, git, hubRef, makeHubRepo, newJob, newRuntime, tempDir, testHost, workItem, write } from './helpers.ts';

function separateGitScene(t: TestContext): { capDir: string; gitDir: string } {
  const base = tempDir(t);
  const capDir = path.join(base, 'capsules', 'wi_q6');
  const gitDir = path.join(base, 'git', 'wi_q6.git');
  fs.mkdirSync(path.dirname(gitDir), { recursive: true });
  git(base, 'init', '-q', '--separate-git-dir=' + gitDir, capDir);
  return { capDir, gitDir };
}

function gitDirOf(worktree: string): string {
  const r = spawnSync('git', ['rev-parse', '--absolute-git-dir'], {
    cwd: worktree, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(worktree) },
  });
  return r.status === 0 ? fs.realpathSync(r.stdout.trim()) : '';
}

function quarantinedSibling(p: string): string {
  const m = fs.readdirSync(path.dirname(p)).filter((n) => n.startsWith(path.basename(p) + '.quarantined.'));
  assert.equal(m.length, 1, `one quarantined sibling of ${p}: ${m.join(', ')}`);
  return fs.realpathSync(path.join(path.dirname(p), m[0]!));
}

test('TestQuarantinedWorktreePointsAtItsOwnGitDir', { timeout: 30_000 }, async (t) => {
  const { capDir, gitDir } = separateGitScene(t);
  await quarantineCapsule(capDir, gitDir);
  git(path.dirname(capDir), 'init', '-q', '--separate-git-dir=' + gitDir, capDir);
  assert.equal(gitDirOf(quarantinedSibling(capDir)), quarantinedSibling(gitDir));
});

test('TestCrashMidQuarantineKeepsPairing', { timeout: 30_000 }, async (t) => {
  const { capDir, gitDir } = separateGitScene(t);
  const moved = gitDir + '.quarantined.crash';
  fs.renameSync(gitDir, moved);
  fs.writeFileSync(path.join(capDir, '.git'), 'gitdir: ' + moved + '\n');
  await quarantineCapsule(capDir, gitDir);
  git(path.dirname(capDir), 'init', '-q', '--separate-git-dir=' + gitDir, capDir);
  assert.equal(gitDirOf(quarantinedSibling(capDir)), fs.realpathSync(moved));
});

test('TestCarrierFetchBlipDoesNotBlock', { timeout: 30_000 }, async (t) => {
  const orig = { ...reposSeams };
  t.after(() => Object.assign(reposSeams, orig));
  reposSeams.carrierFetchBackoffMs = 1;
  let calls = 0;
  let first = new Error("git ls-remote: fatal: unable to access 'http://hub/wi.git/': Failed to connect to hub port 80: Connection refused");
  reposSeams.fetchTaskRef = async () => {
    calls++;
    if (calls === 1) throw first;
    return '';
  };
  const dir = tempDir(t);
  const { r } = newRuntime(dir);
  const j = newJob(dir, 'wi_cr10');
  assert.equal(await restoreTaskRepoState(r, null, j, j.git, 'app', tempDir(t)), '');
  assert.equal(calls, 2, 'the blip is retried once');
  calls = 0;
  first = new Error("git ls-remote: fatal: unable to access 'http://hub/wi.git/': The requested URL returned error: 403");
  await assert.rejects(restoreTaskRepoState(r, null, j, j.git, 'app', tempDir(t)));
  assert.equal(calls, 1, 'a permanent refusal fails without a retry');
});

/** sealTaskScene: a claimed WI with an unpushed task-repo commit and uncommitted work, closed blocked while the hub refuses every push. */
async function sealTaskScene(t: TestContext, wi: string) {
  const src = tempDir(t);
  git(src, 'init', '-q', '-b', 'main');
  write(path.join(src, 'local.txt'), 'local source\n');
  git(src, 'add', '.');
  git(src, 'commit', '-q', '-m', 'init');
  const dir = tempDir(t);
  const { r } = newRuntime(dir);
  const hubRepo = makeHubRepo(path.join(dir, 'remotes', wi + '.git'));
  const job = (): JobCore => {
    const j = newJob(dir, wi, { item: workItem({ id: wi, project: 'proj' }), repos: [{ name: 'app', url: 'file://' + src }] });
    j.git.remoteURL = hubRepo;
    j.git.carrierAlerts = new CarrierAlerts();
    return j;
  };
  const j = job();
  await claimScene(r, testHost(r), j);
  const repo = path.join(j.capsuleDir, 'repos', 'app');
  write(path.join(repo, 'work.txt'), 'committed work\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'repo work');
  const workHead = git(repo, 'rev-parse', 'HEAD').trim();
  write(path.join(repo, 'work.txt'), 'committed work\nplus uncommitted edit\n');
  write(path.join(repo, 'e2e_test.go'), 'package app // authored, never committed\n');
  const hook = path.join(hubRepo, 'hooks', 'pre-receive');
  write(hook, '#!/bin/sh\necho refused >&2\nexit 1\n', 0o755);
  await commitPush(null, j.git, 'close');
  await pushTaskWIP(j.git, true, false);
  for (const ref of [taskRefName('app'), taskWIPRefName('app')]) assert.equal(hubRef(hubRepo, ref), '', `setup: ${ref} never reached the hub`);
  fs.rmSync(hook);
  return { r, dir, hubRepo, job, workHead };
}

/** resume: the next claim on the sealing machine, its task repos from the sealed scene (the quarantined generation). */
async function resume(g: Awaited<ReturnType<typeof sealTaskScene>>): Promise<JobCore> {
  const j = g.job();
  await prepareCapsule(g.r, null, j);
  const gen = fs.readdirSync(path.dirname(j.capsuleDir)).find((n) => n.startsWith(path.basename(j.capsuleDir) + '.quarantined.'));
  assert.ok(gen, 'the sealed scene was quarantined');
  j.sealedScene = path.join(path.dirname(j.capsuleDir), gen);
  await materialize(g.r, testHost(g.r), null, j);
  return j;
}

test('TestSameMachineBlockedResumeRestoresTaskReposFromSealedScene', { timeout: 60_000 }, async (t) => {
  const g = await sealTaskScene(t, 'wi_seal_task_repos');
  const j = await resume(g);
  const repoB = path.join(j.capsuleDir, 'repos', 'app');
  assert.equal(git(repoB, 'rev-parse', 'HEAD').trim(), g.workHead, 'the unpushed commit is back');
  assert.match(fs.readFileSync(path.join(repoB, 'e2e_test.go'), 'utf8'), /never committed/);
  assert.equal(fs.readFileSync(path.join(repoB, 'work.txt'), 'utf8'), 'committed work\nplus uncommitted edit\n');
  const left = fs.readdirSync(path.dirname(j.git.gitDir)).filter((n) => n.startsWith('pf-carrier-'));
  assert.deepEqual(left, [], 'the sealed-scene store is removed after the restore');
});

test('TestSealedSceneStoreFailureRefusesTheResume', { timeout: 60_000 }, async (t) => {
  const g = await sealTaskScene(t, 'wi_seal_store_fail');
  const orig = reposSeams.snapshotTaskRepos;
  t.after(() => {
    reposSeams.snapshotTaskRepos = orig;
  });
  reposSeams.snapshotTaskRepos = async () => ({ want: ['app'], failed: [] }); // claims success, wrote nothing
  const pe = asPfError(await resume(g).then(() => null, (e: unknown) => e));
  assert.equal(pe?.code, 'DAEMON-507');
  assert.match(pe!.detail, /repos\/app/);
});
