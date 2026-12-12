// go-recover-stepwip.test.ts — stepwip_test.go (the task-repo WIP push of the driver's step-end hook and of the
// shutdown's SaveTaskWIP), ported by name (polyforge#286 dev.29 D1e). The crash-and-reclaim test runs over the REAL
// capsule scene (D1f) and capsule git (D3b): the rig's scene and git seams are put back (rig.scene.restore()), the
// task repo is a local checkout served as a file:// registry URL and the hub's bare repo a local path, as Go's
// wipRig. Go's pristine demo bundle is the repository's built-in "develop" lane (as runtime-core's realscene test).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DirRepos } from '../../../execution/src/capsule/index.ts';
import { dropJob, start } from '@polyforge/pf-engine/runtime/core';
import { taskWIPRefName, type Opts as GitOpts } from '../../../execution/src/gitops/index.ts';
import { recoverSeams, stepEnded } from '@polyforge/pf-engine/runtime/recover';
import { jobOf } from '@polyforge/pf-engine/runtime/state';
import { FakeHub, newTestRuntime, seedJob, testCapsuleDir } from './helpers.ts';

const builtinWorkflows = fileURLToPath(new URL('../../../../workflows', import.meta.url));

function git(dir: string | null, ...args: string[]): string {
  return execFileSync('git', dir === null ? args : ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function gitOK(...args: string[]): string | null {
  try {
    return git(null, ...args);
  } catch {
    return null;
  }
}

/** isolateGitConfig (wip_restore_test.go:339) and setGitIdentity: the process env for the test, restored after. */
async function isolatedGitEnv(): Promise<{ dir: string; restore: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'd1e-gitcfg-'));
  const gc = join(dir, 'gitconfig');
  await writeFile(gc, '');
  await mkdir(join(dir, 'xdg'), { recursive: true });
  const env: Record<string, string> = {
    GIT_CONFIG_GLOBAL: gc,
    XDG_CONFIG_HOME: join(dir, 'xdg'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'pf-test',
    GIT_AUTHOR_EMAIL: 'pf-test@invalid',
    GIT_COMMITTER_NAME: 'pf-test',
    GIT_COMMITTER_EMAIL: 'pf-test@invalid',
  };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  return {
    dir,
    restore: async () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('TestStepEndWIPSurvivesACrashAndReclaim', { timeout: 120_000 }, async () => {
  const genv = await isolatedGitEnv();
  const hub = new FakeHub();
  hub.bundle = 'develop';
  const rig = await newTestRuntime({ workflowsDir: builtinWorkflows }, hub);
  rig.scene.restore(); // the real prepareCapsule/materialize/sealReadOnly and gitops
  const wi = 'wi_wip_stepend';
  try {
    // newWIPRig (wip_restore_test.go:36): the task repo "app", the WI's hub bare, the first claim, one work commit
    const source = join(rig.ws, '.repo', 'app');
    await mkdir(source, { recursive: true });
    git(source, 'init', '-q', '-b', 'main');
    await writeFile(join(source, 'local.txt'), 'local source\n');
    git(source, 'add', '.');
    git(source, 'commit', '-q', '-m', 'w079 init');
    hub.repos = [{ name: 'app', url: 'file://' + source }];
    const hubRoot = join(rig.dir, 'hub-root');
    const hubBare = join(hubRoot, wi + '.git');
    await mkdir(hubRoot, { recursive: true });
    git(null, 'init', '-q', '--bare', '-b', 'main', hubBare);
    git(null, '--git-dir', hubBare, 'config', 'receive.advertisePushOptions', 'true');
    git(null, '--git-dir', hubBare, 'config', 'receive.shallowUpdate', 'true');
    rig.r.cfg.gitRemoteBase = hubRoot;
    await start(rig.r, null, wi, {});
    const repoDir = join(testCapsuleDir(rig, wi), DirRepos, 'app');
    await writeFile(join(repoDir, 'work.txt'), 'committed work\n');
    git(repoDir, 'add', '-A');
    git(repoDir, 'commit', '-q', '-m', 'repo work');
    const workHead = git(repoDir, 'rev-parse', 'HEAD');
    // dirty (wip_restore_test.go:87): a staged tracked edit, an untracked file, a deleted tracked file, an ignored one
    await writeFile(join(repoDir, 'work.txt'), 'committed work\nplus uncommitted edit\n');
    git(repoDir, 'add', 'work.txt');
    await writeFile(join(repoDir, 'e2e_test.go'), 'package app // authored, never committed\n');
    await unlink(join(repoDir, 'local.txt'));
    await writeFile(join(git(repoDir, 'rev-parse', '--absolute-git-dir'), 'info', 'exclude'), '*.log\n');
    await writeFile(join(repoDir, 'debug.log'), 'ignored noise\n');

    await stepEnded(rig.r, wi)(new AbortController().signal);

    const wip = gitOK('--git-dir', hubBare, 'rev-parse', '--verify', '-q', taskWIPRefName('app'));
    assert.ok(wip !== null && wip !== '', 'the step end left no refs/pf-wip/app for a dirty task repo');
    assert.equal(gitOK('--git-dir', hubBare, 'rev-parse', '--verify', '-q', wip + '^'), workHead, 'WIP parent = the work head');

    // kill -9 and a re-claim elsewhere: no close point runs, the job and the local capsule are gone, the hub frees
    // the work item
    const j = jobOf(rig.r, wi)!;
    await j.agent?.terminate(2_000);
    dropJob(rig.r, j);
    await rm(testCapsuleDir(rig, wi), { recursive: true, force: true });
    hub.forceEnd(wi);

    await start(rig.r, null, wi, {});
    const repoB = join(testCapsuleDir(rig, wi), DirRepos, 'app');
    assert.equal(git(repoB, 'rev-parse', 'HEAD'), workHead, 're-claimed HEAD');
    assert.equal(await readFile(join(repoB, 'work.txt'), 'utf8'), 'committed work\nplus uncommitted edit\n', 'the uncommitted edit is missing');
    assert.ok((await readFile(join(repoB, 'e2e_test.go'), 'utf8')).includes('never committed'), 'the untracked file is missing');
    await jobOf(rig.r, wi)?.agent?.terminate(2_000);
  } finally {
    await rig.cleanup();
    await genv.restore();
  }
});

test('TestAgentStartCarriesTheStepEndHook', { timeout: 20_000 }, async () => {
  // Go runs it over the wipRig (a first claim, its kill and a re-claim); the hook rides every derivation the
  // runtime starts, so one claim over the fake scene carries the same assertion
  const rig = await newTestRuntime();
  try {
    await start(rig.r, null, 'wi_wip_hook', {});
    assert.equal(rig.engine.starts.length, 1, 'one derivation');
    assert.equal(typeof rig.engine.starts[0]!.stepEnded, 'function', 'the agent start got no StepEnded hook');
  } finally {
    await rig.cleanup();
  }
});

test('TestSaveTaskWIPReturnsAtItsDeadline', { timeout: 20_000 }, async () => {
  const rig = await newTestRuntime();
  try {
    const wi = 'wi_wip_bound';
    await seedJob(rig, wi);
    const entered = Promise.withResolvers<GitOpts>();
    const release = Promise.withResolvers<void>();
    recoverSeams.pushTaskWIP = async (o) => {
      entered.resolve(o);
      await release.promise;
    };
    const signal = AbortSignal.timeout(300);
    const t0 = Date.now();
    await rig.r.lc.saveTaskWIPOf(signal, wi);
    const took = Date.now() - t0;
    const o = await entered.promise;
    release.resolve();
    assert.ok(took <= 5_000, `SaveTaskWIP took ${took}ms on a hung push, want its 300ms signal`);
    // Go: the push's context carries the caller's deadline — here the push's signal IS the caller's
    assert.equal(o.signal, signal, "push signal = the caller's");
  } finally {
    await rig.cleanup();
  }
});
