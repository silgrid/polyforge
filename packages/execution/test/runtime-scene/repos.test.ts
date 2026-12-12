// Port of the task-repo tests of internal/polyforge/runtime (polyforge#286 dev.29 D1f): repos_test.go,
// carrier_restore_test.go, wip_restore_test.go, task_git_env_lowspeed_repro_test.go and the checkout half of
// w80_target_branch_{checkout,create_only,remote}_test.go. The Go tests drive Start/Stop (D1d); here a claim is
// claimScene (prepareCapsule, adoptStaged, materialize) on a job of the same wi, a re-claim a new job over the same
// capsule path, and a close's carrier/WIP lane gitops.commitPush + gitops.pushTaskWIP (D3b) — the parts this port
// owns run exactly as the claim runs them. The fixed target branch is set on the job (D1a computes it).

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CapsuleJSON, DirRepos } from '../../src/capsule/index.ts';
import { asPfError } from '@polyforge/kernel';
import { CarrierAlerts, EventTaskWIPNotApplied, commitPush, pushTaskWIP, taskRefName, taskWIPRefName } from '../../src/gitops/index.ts';
import { reposSeams } from '../../src/runtime/scene/index.ts';
import { checkoutWIPTree, taskGitEnv } from '../../src/runtime/scene/repos.ts';
import { materialize } from '../../src/runtime/scene/index.ts';
import type { JobCore, RuntimeCore } from '../../../pf-engine/src/runtime/state/index.ts';
import { claimScene, git, gitOK, hubRef, makeHubRepo, newJob, newRuntime, tempDir, testHost, workItem, write } from './helpers.ts';

/** fakeTaskRemote: a task origin (non-bare, branch main) with one commit; answers dir, url, head. */
function fakeTaskRemote(t: TestContext, marker = 'hello.txt', body = 'hello\n'): { dir: string; url: string; head: string } {
  const dir = tempDir(t);
  git(dir, 'init', '-q', '-b', 'main');
  write(path.join(dir, marker), body);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return { dir, url: 'file://' + dir, head: git(dir, 'rev-parse', 'HEAD').trim() };
}

function capsuleRepos(capDir: string): Record<string, string> {
  return JSON.parse(fs.readFileSync(path.join(capDir, CapsuleJSON), 'utf8')).repos ?? {};
}

interface Claim {
  dir: string;
  r: RuntimeCore;
  hubRepo: string;
  events: Record<string, unknown>[];
  wi: string;
  repos: { name: string; url: string }[];
  job(): JobCore;
  claim(targetBranch?: string): Promise<JobCore>;
}

/** rig: a runtime, the WI's empty hub repo, an inventory; claim() runs one claim scene on a fresh job. */
function rig(t: TestContext, wi: string, repos: { name: string; url: string }[]): Claim {
  const dir = tempDir(t);
  const events: Record<string, unknown>[] = [];
  const { r } = newRuntime(dir, { eventTap: (_wi, kind, body) => events.push({ kind, ...body }) });
  const hubRepo = makeHubRepo(path.join(dir, 'remotes', wi + '.git'));
  const c: Claim = {
    dir, r, hubRepo, events, wi, repos,
    job() {
      const j = newJob(dir, wi, { item: workItem({ id: wi, project: 'proj', status: 'queued' }), repos: c.repos });
      j.git.remoteURL = hubRepo;
      j.git.eventSink = (kind, body) => events.push({ kind, ...body });
      j.git.carrierAlerts = new CarrierAlerts();
      return j;
    },
    async claim(targetBranch = '') {
      const j = c.job();
      j.targetBranch = targetBranch;
      await claimScene(r, testHost(r), j);
      return j;
    },
  };
  return c;
}

function repoDir(j: JobCore, name = 'app'): string {
  return path.join(j.capsuleDir, DirRepos, name);
}

/** workCommit: one commit of work.txt in the job's task repo; answers its SHA. */
function workCommit(j: JobCore, body = 'durable work\n'): string {
  write(path.join(repoDir(j), 'work.txt'), body);
  git(repoDir(j), 'add', '-A');
  git(repoDir(j), 'commit', '-q', '-m', 'repo work');
  return git(repoDir(j), 'rev-parse', 'HEAD').trim();
}

/** close: the close points' carrier and WIP lanes (gitops), as a blocked close runs them. */
async function close(j: JobCore, keep = true): Promise<void> {
  const res = await commitPush(null, j.git, 'close');
  assert.equal(res.err, null, `the close publish: ${String(res.err)}`);
  await pushTaskWIP(j.git, keep, true);
}

test('TestStartClonesTaskRepos', { timeout: 60_000 }, async (t) => {
  const { url, head } = fakeTaskRemote(t);
  const c = rig(t, 'wi_repo1', [{ name: 'app', url }]);
  const j = await c.claim();
  assert.ok(fs.existsSync(path.join(repoDir(j), '.git')), 'a real clone');
  assert.equal(fs.readFileSync(path.join(repoDir(j), 'hello.txt'), 'utf8'), 'hello\n');
  assert.equal(capsuleRepos(j.capsuleDir).app, head, 'the claim-time HEAD is the baseline');
  assert.match(fs.readFileSync(path.join(j.capsuleDir, '.gitignore'), 'utf8'), /\/repos\//);
  for (const line of git(j.capsuleDir, 'status', '--porcelain', '-uall').split('\n')) {
    assert.ok(!line.trim().startsWith('repos/'), `the capsule git sees ${line}`);
  }
});

// Go: a journal replay of the same session's crashed start. Here: the next claim of the work item over the husk.
test('TestClaimReplayQuarantinesHusk', { timeout: 60_000 }, async (t) => {
  const { url } = fakeTaskRemote(t);
  const c = rig(t, 'wi_repo2', [{ name: 'app', url }]);
  const j = await c.claim();
  write(path.join(repoDir(j), 'dirty.txt'), 'uncommitted\n');
  const j2 = await c.claim();
  assert.ok(!fs.existsSync(path.join(repoDir(j2), 'dirty.txt')), 'the replayed claim never reuses the husk');
  const husks = fs.readdirSync(path.dirname(j.capsuleDir)).filter((n) => n.startsWith('wi_repo2.quarantined.'));
  assert.equal(husks.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(j.capsuleDir), husks[0]!, DirRepos, 'app', 'dirty.txt'), 'utf8'), 'uncommitted\n');
});

test('TestCloneFailureBlocksTicket', { timeout: 60_000 }, async (t) => {
  const c = rig(t, 'wi_repo3', [{ name: 'app', url: 'file:///nonexistent/nope.git' }]);
  const j = c.job();
  const err = await claimScene(c.r, testHost(c.r), j).then(() => null, (e: unknown) => e);
  const pe = asPfError(err);
  assert.equal(pe?.code, 'DAEMON-507');
  assert.match(pe!.detail, /app/);
  assert.ok(!fs.existsSync(repoDir(j)), 'a failed clone leaves no worktree');
  const c2 = rig(t, 'wi_repo4', [{ name: '../escape', url: 'file:///nonexistent/x.git' }]);
  const err2 = await claimScene(c2.r, testHost(c2.r), c2.job()).then(() => null, (e: unknown) => e);
  assert.equal(asPfError(err2)?.code, 'DAEMON-507', 'an unsafe name is refused before any clone');
});

test('TestReclaimRestoresTaskRepoFromCarrier', { timeout: 60_000 }, async (t) => {
  const { dir: remoteDir, url, head } = fakeTaskRemote(t);
  const c = rig(t, 'wi_durab', [{ name: 'app', url }]);
  const j = await c.claim();
  assert.equal(capsuleRepos(j.capsuleDir).app, head);
  const workHead = workCommit(j);
  git(repoDir(j), 'push', '-q', c.hubRepo, 'HEAD:refs/pf-task/app');
  const j2 = await c.claim();
  assert.ok(fs.readdirSync(path.dirname(j.capsuleDir)).some((n) => n.startsWith('wi_durab.quarantined.')), 'the old scene is quarantined');
  assert.equal(git(repoDir(j2), 'rev-parse', 'HEAD').trim(), workHead);
  assert.equal(fs.readFileSync(path.join(repoDir(j2), 'work.txt'), 'utf8'), 'durable work\n');
  assert.equal(capsuleRepos(j2.capsuleDir).app, workHead);
  assert.equal(git(remoteDir, 'rev-parse', 'HEAD').trim(), head, 'the task origin never moved');
});

// --- carrier_restore_test.go ---

async function carrierRig(t: TestContext, wi: string, publish: boolean) {
  const src = fakeTaskRemote(t, 'local.txt', 'local source\n');
  const c = rig(t, wi, [{ name: 'app', url: src.url }]);
  const j = await c.claim();
  const workHead = workCommit(j);
  if (publish) git(repoDir(j), 'push', '-q', c.hubRepo, 'HEAD:refs/pf-task/app');
  return { c, src, j, workHead };
}

test('TestReclaimRestoresCarrierFromDetachedHeadSource', { timeout: 60_000 }, async (t) => {
  const { c, src, workHead } = await carrierRig(t, 'wi_detached', true);
  write(path.join(src.dir, 'later.txt'), 'later\n');
  git(src.dir, 'add', '-A');
  git(src.dir, 'commit', '-q', '-m', 'later');
  git(src.dir, 'checkout', '-q', '--detach', 'HEAD~1');
  assert.ok(!gitOK(src.dir, 'symbolic-ref', 'HEAD'), 'setup: the source is detached');
  const j2 = await c.claim();
  assert.equal(git(repoDir(j2), 'rev-parse', 'HEAD').trim(), workHead);
  assert.equal(fs.readFileSync(path.join(repoDir(j2), 'work.txt'), 'utf8'), 'durable work\n');
  assert.equal(git(repoDir(j2), 'status', '--porcelain'), '', 'the restored worktree is clean');
  assert.equal(capsuleRepos(j2.capsuleDir).app, workHead);
  assert.equal(git(repoDir(j2), 'symbolic-ref', '--short', 'HEAD').trim(), 'pf-carrier', 'a detached source lands on the fallback branch');
});

test('TestReclaimRefusesWhenCarrierCannotBeRestored', { timeout: 60_000 }, async (t) => {
  const { c } = await carrierRig(t, 'wi_unrestorable', true);
  fs.writeFileSync(path.join(c.hubRepo, 'refs', 'pf-task', 'app'), 'ab'.repeat(20) + '\n');
  const j2 = c.job();
  const err = await claimScene(c.r, testHost(c.r), j2).then(() => null, (e: unknown) => e);
  const pe = asPfError(err);
  assert.equal(pe?.code, 'DAEMON-507');
  assert.match(pe!.detail, /task_repo_restore_failed/);
  assert.match(pe!.detail, /refs\/pf-task\/app/);
  assert.ok(!fs.existsSync(repoDir(j2)), 'no fresh clone without the WI\'s commits is left in place');
});

test('TestFreshClaimWithoutCarrierClonesNormally', { timeout: 60_000 }, async (t) => {
  const { c, src } = await carrierRig(t, 'wi_nocarrier', false);
  git(src.dir, 'checkout', '-q', '--detach', 'HEAD');
  const j2 = await c.claim();
  assert.equal(git(repoDir(j2), 'rev-parse', 'HEAD').trim(), src.head);
  assert.equal(capsuleRepos(j2.capsuleDir).app, src.head);
});

test('TestRecordedReposSurviveAnEmptyInventory', { timeout: 60_000 }, async (t) => {
  const { c, j, workHead } = await carrierRig(t, 'wi_union', true);
  fs.writeFileSync(path.join(j.capsuleDir, CapsuleJSON), JSON.stringify({ work_item_id: c.wi, repos: { app: workHead } }));
  fs.rmSync(repoDir(j), { recursive: true, force: true });
  const j2 = c.job();
  j2.repos = null; // the empty inventory
  const err = await materialize(c.r, testHost(c.r), null, j2).then(() => null, (e: unknown) => e);
  const pe = asPfError(err);
  assert.equal(pe?.code, 'DAEMON-507');
  assert.match(pe!.detail, /app/);
});

// A transient carrier read failure (a hub blip) is retried with backoff (three retries) before the claim gives
// up; a refusal fails at once (repos.go restoreTaskRepoState, the fetchTaskRefFn seam of Go's crash-window and
// recovery tests).
test('restoreTaskRepoState retries a transient carrier fetch, never a refusal', { timeout: 60_000 }, async (t) => {
  const { c, workHead } = await carrierRig(t, 'wi_blip', true);
  const orig = { ...reposSeams };
  t.after(() => Object.assign(reposSeams, orig));
  reposSeams.carrierFetchBackoffMs = 5;
  let calls = 0;
  reposSeams.fetchTaskRef = async (signal, o, dir, name) => {
    calls++;
    if (calls <= 3) throw new Error('fatal: unable to access the hub: Could not resolve host: hub');
    return orig.fetchTaskRef(signal, o, dir, name);
  };
  const j2 = await c.claim();
  assert.equal(calls, 4, 'three transient failures, then the read');
  assert.equal(git(repoDir(j2), 'rev-parse', 'HEAD').trim(), workHead);
  calls = 0;
  reposSeams.fetchTaskRef = async () => {
    calls++;
    throw new Error('fatal: Authentication failed');
  };
  await assert.rejects(c.claim(), /carrier refs\/pf-task\/app fetch failed: fatal: Authentication failed/);
  assert.equal(calls, 1, 'a refusal is not retried');
  calls = 0;
  reposSeams.fetchTaskRef = async () => {
    calls++;
    throw new Error('Could not resolve host: hub');
  };
  await assert.rejects(c.claim(), /fetch failed/);
  assert.equal(calls, 4, 'the retries are bounded: the first read and three retries');
});

// --- wip_restore_test.go ---

async function wipRig(t: TestContext, wi: string) {
  const src = fakeTaskRemote(t, 'local.txt', 'local source\n');
  const c = rig(t, wi, [{ name: 'app', url: src.url }]);
  const j = await c.claim();
  const workHead = workCommit(j, 'committed work\n');
  const dirty = (): void => {
    write(path.join(repoDir(j), 'work.txt'), 'committed work\nplus uncommitted edit\n');
    git(repoDir(j), 'add', 'work.txt');
    write(path.join(repoDir(j), 'e2e_test.go'), 'package app // authored, never committed\n');
    fs.rmSync(path.join(repoDir(j), 'local.txt'));
    write(path.join(repoDir(j), '.git', 'info', 'exclude'), '*.log\n');
    write(path.join(repoDir(j), 'debug.log'), 'ignored noise\n');
  };
  return { c, j, workHead, dirty };
}

test('TestBlockedResumeRestoresUncommittedTaskWork', { timeout: 60_000 }, async (t) => {
  const { c, j, workHead, dirty } = await wipRig(t, 'wi_wip_restore');
  dirty();
  await close(j);
  assert.equal(hubRef(c.hubRepo, taskRefName('app')), workHead);
  const wip = hubRef(c.hubRepo, taskWIPRefName('app'));
  assert.ok(wip, 'the close left refs/pf-wip/app');
  const j2 = await c.claim();
  assert.equal(git(repoDir(j2), 'rev-parse', 'HEAD').trim(), workHead);
  assert.equal(fs.readFileSync(path.join(repoDir(j2), 'work.txt'), 'utf8'), 'committed work\nplus uncommitted edit\n');
  assert.match(fs.readFileSync(path.join(repoDir(j2), 'e2e_test.go'), 'utf8'), /never committed/);
  assert.ok(!fs.existsSync(path.join(repoDir(j2), 'local.txt')), 'the deleted file stays deleted');
  assert.ok(!fs.existsSync(path.join(repoDir(j2), 'debug.log')), 'an ignored file is not carried');
  assert.equal(git(repoDir(j2), 'diff', '--cached', '--name-only'), '', 'the index stays on HEAD');
  const lines = new Set(git(repoDir(j2), 'status', '--porcelain').split('\n').map((l) => l.trim()));
  for (const want of ['M work.txt', 'D local.txt', '?? e2e_test.go']) assert.ok(lines.has(want), `status misses ${want}`);
  assert.equal(capsuleRepos(j2.capsuleDir).app, workHead);
  assert.deepEqual(c.events.filter((e) => e.kind === EventTaskWIPNotApplied), []);
});

test('TestReclaimSkipsWIPOnParentMismatch', { timeout: 60_000 }, async (t) => {
  const { c, j, workHead, dirty } = await wipRig(t, 'wi_wip_mismatch');
  dirty();
  await close(j);
  const wip = hubRef(c.hubRepo, taskWIPRefName('app'));
  assert.ok(wip);
  git(repoDir(j), 'commit', '-q', '-m', 'later commit');
  const later = git(repoDir(j), 'rev-parse', 'HEAD').trim();
  git(repoDir(j), 'push', '-q', c.hubRepo, 'HEAD:' + taskRefName('app'));
  const j2 = await c.claim();
  assert.equal(git(repoDir(j2), 'rev-parse', 'HEAD').trim(), later);
  assert.equal(git(repoDir(j2), 'status', '--porcelain'), '', 'a mismatched WIP is not applied');
  const ev = c.events.filter((e) => e.kind === EventTaskWIPNotApplied);
  assert.equal(ev.length, 1);
  assert.equal(ev[0]!.wip, wip);
  assert.equal(ev[0]!.wip_parent, workHead);
  assert.equal(ev[0]!.head, later);
  assert.equal(ev[0]!.repo, 'app');
});

test('TestCleanTaskRepoProducesNoWIPRef', { timeout: 60_000 }, async (t) => {
  const { c, j, workHead } = await wipRig(t, 'wi_wip_clean');
  await close(j);
  assert.equal(hubRef(c.hubRepo, taskRefName('app')), workHead);
  assert.equal(hubRef(c.hubRepo, taskWIPRefName('app')), '', 'a clean task repo has no WIP ref');
  const j2 = await c.claim();
  assert.equal(git(repoDir(j2), 'status', '--porcelain'), '');
});

test('TestWIPCheckoutNeverFollowsASymlinkOutOfTheRepo', { timeout: 60_000 }, async (t) => {
  const root = tempDir(t);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'a'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  write(path.join(repo, 'a', 'b.txt'), 'tracked\n');
  write(path.join(repo, 'top.txt'), 'top\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const head = git(repo, 'rev-parse', 'HEAD').trim();
  const work = path.join(root, 'work');
  git(root, 'clone', '-q', repo, work);
  fs.rmSync(path.join(work, 'a'), { recursive: true });
  fs.symlinkSync('../shared', path.join(work, 'a'));
  write(path.join(work, 'top.txt'), 'top, edited\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'pf-wip');
  const wip = git(work, 'rev-parse', 'HEAD').trim();
  git(repo, 'fetch', '-q', work, 'HEAD');
  const outside = path.join(root, 'shared', 'b.txt');
  write(outside, "not the repo's\n");
  await checkoutWIPTree(null, repo, head, wip);
  assert.equal(fs.readFileSync(outside, 'utf8'), "not the repo's\n", 'nothing outside the repo is touched');
  assert.ok(fs.lstatSync(path.join(repo, 'a')).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(repo, 'top.txt'), 'utf8'), 'top, edited\n');
  assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), head);
  assert.equal(git(repo, 'diff', '--cached', '--name-only'), '');
});

// --- task_git_env_lowspeed_repro_test.go ---

function withEnv(t: TestContext, k: string, v: string | undefined): void {
  const had = Object.hasOwn(process.env, k);
  const old = process.env[k];
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
  t.after(() => {
    if (had) process.env[k] = old;
    else delete process.env[k];
  });
}

test('TestTaskGitEnvKeepsGitLowSpeedDefaults', { timeout: 10_000 }, (t) => {
  withEnv(t, 'GIT_HTTP_LOW_SPEED_LIMIT', undefined);
  withEnv(t, 'GIT_HTTP_LOW_SPEED_TIME', undefined);
  const env = taskGitEnv();
  for (const want of ['GIT_HTTP_LOW_SPEED_LIMIT=1000', 'GIT_HTTP_LOW_SPEED_TIME=60', 'GIT_TERMINAL_PROMPT=0']) {
    assert.ok(env.includes(want), `taskGitEnv lacks ${want}`);
  }
});

test('TestTaskGitEnvKeepsGitLowSpeedOverrides', { timeout: 10_000 }, (t) => {
  withEnv(t, 'GIT_HTTP_LOW_SPEED_LIMIT', '204800');
  withEnv(t, 'GIT_HTTP_LOW_SPEED_TIME', '900');
  const env = taskGitEnv();
  for (const want of ['GIT_HTTP_LOW_SPEED_LIMIT=204800', 'GIT_HTTP_LOW_SPEED_TIME=900']) assert.ok(env.includes(want), `dropped ${want}`);
  for (const no of ['GIT_HTTP_LOW_SPEED_LIMIT=1000', 'GIT_HTTP_LOW_SPEED_TIME=60']) assert.ok(!env.includes(no), `appended ${no}`);
});

// --- w80_target_branch_*_test.go: the checkout half ---

test('TestW80TargetBranchChecksOutExistingBranch', { timeout: 60_000 }, async (t) => {
  const src = fakeTaskRemote(t, 'readme.txt', 'main\n');
  git(src.dir, 'checkout', '-q', '-b', 'epic/5');
  write(path.join(src.dir, 'epic.txt'), 'epic work\n');
  git(src.dir, 'add', '-A');
  git(src.dir, 'commit', '-q', '-m', 'epic tip');
  const branchHead = git(src.dir, 'rev-parse', 'epic/5').trim();
  git(src.dir, 'checkout', '-q', 'main');
  const c = rig(t, 'wi_w80co', [{ name: 'app', url: src.url }]);
  const j = await c.claim('epic/5');
  assert.equal(git(repoDir(j), 'rev-parse', 'HEAD').trim(), branchHead);
  assert.equal(git(repoDir(j), 'symbolic-ref', '--short', 'HEAD').trim(), 'epic/5');
});

test('TestW80TargetBranchCarrierOnFixedBranch', { timeout: 60_000 }, async (t) => {
  const src = fakeTaskRemote(t, 'local.txt', 'local source\n');
  git(src.dir, 'branch', 'epic/6');
  const c = rig(t, 'wi_w80carrier', [{ name: 'app', url: src.url }]);
  const j = await c.claim('epic/6');
  const workHead = workCommit(j);
  git(repoDir(j), 'push', '-q', c.hubRepo, 'HEAD:refs/pf-task/app');
  const j2 = await c.claim('epic/6');
  assert.equal(git(repoDir(j2), 'rev-parse', 'HEAD').trim(), workHead);
  assert.equal(git(repoDir(j2), 'symbolic-ref', '--short', 'HEAD').trim(), 'epic/6');
});

test('TestW80TargetBranchWithoutTargetUnchanged', { timeout: 60_000 }, async (t) => {
  const src = fakeTaskRemote(t, 'local.txt', 'local source\n');
  const c = rig(t, 'wi_w80plainrepos', [{ name: 'app', url: src.url }]);
  const j = await c.claim();
  assert.equal(git(repoDir(j), 'rev-parse', 'HEAD').trim(), src.head);
  assert.equal(git(repoDir(j), 'symbolic-ref', '--short', 'HEAD').trim(), 'main');
  assert.equal(git(repoDir(j), 'ls-remote', '--heads', 'origin').trim(), src.head + '\trefs/heads/main');
});

test('TestW80TargetBranchCreatesFromDefaultTip', { timeout: 60_000 }, async (t) => {
  const src = fakeTaskRemote(t, 'readme.txt', 'main\n');
  const c = rig(t, 'wi_w80create', [{ name: 'app', url: src.url }]);
  const j = await c.claim('epic/8');
  assert.equal(git(repoDir(j), 'symbolic-ref', '--short', 'HEAD').trim(), 'epic/8');
  assert.equal(git(repoDir(j), 'rev-parse', 'HEAD').trim(), src.head);
  assert.equal(git(repoDir(j), 'ls-remote', '--heads', 'origin').trim(), `${src.head}\trefs/heads/epic/8\n${src.head}\trefs/heads/main`);
});

/** parkPushes: every target-branch push waits at the seam until release(); arrived() counts the parked ones. */
function parkPushes(t: TestContext) {
  const orig = reposSeams.pushTargetBranch;
  let release!: () => void;
  const gate = new Promise<void>((res) => (release = res));
  let parked = 0;
  const waiters: (() => void)[] = [];
  reposSeams.pushTargetBranch = async (signal, dir, name) => {
    parked++;
    for (const w of waiters.splice(0)) w();
    await gate;
    return orig(signal, dir, name);
  };
  t.after(() => {
    reposSeams.pushTargetBranch = orig;
    release();
  });
  const arrived = async (n: number): Promise<void> => {
    while (parked < n) await new Promise<void>((res) => waiters.push(res));
  };
  return { arrived, release: () => release() };
}

test('TestW80TargetBranchCreateOnlyNeverFastForwards', { timeout: 60_000 }, async (t) => {
  const src = fakeTaskRemote(t, 'readme.txt', 'first\n');
  const m1 = src.head;
  write(path.join(src.dir, 'second.txt'), 'second\n');
  git(src.dir, 'add', '-A');
  git(src.dir, 'commit', '-q', '-m', "the clone's tip, a descendant of M1");
  const m2 = git(src.dir, 'rev-parse', 'main').trim();
  const other = tempDir(t);
  git(other, 'clone', '-q', '--', src.dir, '.');
  const c = rig(t, 'wi_w80co', [{ name: 'app', url: src.url }]);
  const park = parkPushes(t);
  const done = c.claim('epic/12');
  await park.arrived(1);
  git(other, 'push', '-q', src.dir, m1 + ':refs/heads/epic/12');
  park.release();
  const j = await done;
  assert.equal(git(repoDir(j), 'rev-parse', 'HEAD').trim(), m1, 'the create-only push was rejected: the remote copy wins');
  assert.equal(git(repoDir(j), 'symbolic-ref', '--short', 'HEAD').trim(), 'epic/12');
  assert.equal(git(repoDir(j), 'ls-remote', '--heads', 'origin').trim(), `${m1}\trefs/heads/epic/12\n${m2}\trefs/heads/main`);
});

test('TestW80TargetBranchPushRejectedUsesRemote', { timeout: 60_000 }, async (t) => {
  const src = fakeTaskRemote(t, 'readme.txt', 'main\n');
  const other = tempDir(t);
  git(other, 'clone', '-q', '--', src.dir, '.');
  write(path.join(other, 'winner.txt'), "another claim's branch\n");
  git(other, 'add', '-A');
  git(other, 'commit', '-q', '-m', "the remote's copy");
  const winner = git(other, 'rev-parse', 'HEAD').trim();
  const park = parkPushes(t);
  const a = rig(t, 'wi_w80race1', [{ name: 'app', url: src.url }]);
  const b = rig(t, 'wi_w80race2', [{ name: 'app', url: src.url }]);
  const claims = [a.claim('epic/7'), b.claim('epic/7')];
  await park.arrived(2);
  git(other, 'push', '-q', src.dir, 'HEAD:refs/heads/epic/7');
  park.release();
  for (const j of await Promise.all(claims)) {
    assert.equal(git(repoDir(j), 'rev-parse', 'HEAD').trim(), winner, `${j.wi} falls back to the remote's copy`);
    assert.equal(git(repoDir(j), 'symbolic-ref', '--short', 'HEAD').trim(), 'epic/7');
  }
  assert.equal(git(src.dir, 'rev-parse', 'refs/heads/epic/7').trim(), winner, 'the origin keeps exactly the one branch');
});
