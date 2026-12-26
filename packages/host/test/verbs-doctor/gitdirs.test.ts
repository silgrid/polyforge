// gitdirs.test.ts — the "capsule retention" row and --prune-capsules
// (ports internal/polyforge/cli/
// doctor_gitdirs_test.go, same names): what is reclaimable, retired,
// retained or unknown, what a prune slims or deletes, that the station down
// prunes nothing, that the aihub reads stay bounded and only prune
// candidates are walked, and that a scene carrying unmerged work is kept.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitdirsSeams, measureDir, type RetainedDir } from '../../src/verbs/doctor/gitdirs.ts';
import { Temps } from './helpers.ts';
import { age, assertSlimmed, exists, fixture as fixtureOf, liveCapsule, OLD, retention, touch, workItemReads } from './capsulefix.ts';
import { reposClone, git as fixGit } from './gitfix.ts';

const t = new Temps();
const savedMeasure = gitdirsSeams.measureEntry;
afterEach(async () => {
  gitdirsSeams.measureEntry = savedMeasure;
  await t.cleanup();
});
const T = { timeout: 60_000 };
test('TestDoctorGitDirsReportOnlyByDefault', T, async () => {
  const f = await fixtureOf(t, true);
  const { status, detail } = await retention(f);
  assert.equal(status, 'warn');
  for (const w of ['reclaimable 1 (', 'retired 2 (', 'retained 4, ', 'unknown 1 — ', '--prune-capsules', 'nothing was deleted']) assert.ok(detail.includes(w), `${w}: ${detail}`);
  assert.ok(!detail.includes('quarantine'), detail);
  exists(true, f.reclaim, f.retiredGit, f.retiredCap, f.fresh, f.active, f.job, f.ghost, f.activeCap, f.askpass);
});

test('TestDoctorGitDirsPruneRemovesOnlyTerminalPastRetention', T, async () => {
  const f = await fixtureOf(t, true);
  const { status, detail } = await retention(f, '--prune-capsules');
  assert.equal(status, 'pass', detail);
  assert.ok(detail.includes('pruned 2: ') && detail.includes('slimmed 1 to artifacts/ + capsule.json: ' + f.retiredCap), detail);
  for (const p of [f.reclaim, f.retiredGit]) assert.ok(detail.includes(p), p);
  exists(false, f.reclaim, f.retiredGit, join(f.retiredCap, 'runtime-state'));
  assertSlimmed(f.retiredCap);
  exists(true, f.fresh, f.active, f.job, f.ghost, f.activeCap, f.askpass);
});

test('TestDoctorGitDirsPruneNothingWhileDaemonDown', T, async () => {
  const f = await fixtureOf(t, false);
  const { status, detail } = await retention(f, '--prune-capsules');
  assert.notEqual(status, 'fail');
  assert.ok(detail.includes('aihub unreachable') && detail.includes('reclaimable 0'), detail);
  exists(true, f.reclaim, f.retiredGit, f.retiredCap, f.fresh, f.active, f.job, f.ghost, f.activeCap, f.askpass);
});

test('TestDoctorGitDirsAihubReadsAreBounded', T, async () => {
  const f = await fixtureOf(t, true);
  f.unlisted.add('wi_active');
  const { detail } = await retention(f);
  // one list per reading row (retention, rebuildables) and per id only what the lists did not name
  assert.deepEqual(workItemReads(f.seen), { lists: 2, ids: ['wi_active', 'wi_active', 'wi_ghost'] });
  for (const w of ['reclaimable 1 (', 'retired 2 (', 'retained 4, ', 'unknown 1 — ']) assert.ok(detail.includes(w), w);
});

test('TestDoctorGitDirsLocalRetentionReadsNothing', T, async (tt) => {
  for (const c of [
    { name: 'all local', oldReclaim: false, lists: 1, ids: [] as string[], cls: ['reclaimable 0 (0 B)', 'retired 0 (0 B)', 'retained 8, ', 'unknown 0 — '] },
    { name: 'one owner', oldReclaim: true, lists: 1, ids: ['wi_done'], cls: ['reclaimable 1 (', 'retired 0 (0 B)', 'retained 7, ', 'unknown 0 — '] },
  ]) {
    await tt.test(c.name, async () => {
      const f = await fixtureOf(t, true);
      const young = [f.retiredGit, f.retiredCap, f.active, f.ghost, f.activeCap];
      if (!c.oldReclaim) young.push(f.reclaim);
      const now = new Date();
      for (const d of young) utimesSync(d, now, now);
      const { detail } = await retention(f);
      assert.deepEqual(workItemReads(f.seen), { lists: c.lists, ids: c.ids });
      for (const w of c.cls) assert.ok(detail.includes(w), `${w}: ${detail}`);
    });
  }
});

test('TestDoctorGitDirsWalksOnlyPruneCandidates', T, async () => {
  const f = await fixtureOf(t, true);
  utimesSync(f.fresh, OLD, OLD);
  const walked: string[] = [];
  gitdirsSeams.measureEntry = (d: RetainedDir) => {
    walked.push(d.path);
    return measureDir(d);
  };
  const { status, detail } = await retention(f, '--prune-capsules');
  assert.equal(status, 'pass', detail);
  assert.ok(detail.includes('pruned 2: ') && detail.includes('slimmed 1 '), detail);
  assert.deepEqual(walked.sort(), [f.reclaim, f.retiredGit, f.retiredCap, f.fresh].sort());
  exists(false, f.reclaim, f.retiredGit);
  assertSlimmed(f.retiredCap);
  exists(true, f.fresh, f.active, f.job, f.ghost, f.activeCap, f.askpass);
});

test('TestDoctorGitDirsKeepsSceneWithUncommittedChange', T, async () => {
  const f = await fixtureOf(t, true);
  const repo = join(f.retiredCap, 'repos', 'demo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: t.dir() }, stdio: 'ignore' });
  writeFileSync(join(repo, 'wip.txt'), 'uncommitted\n');
  age(f.retiredCap);
  const { status, detail } = await retention(f, '--prune-capsules');
  assert.equal(status, 'pass', detail);
  assert.ok(detail.includes('uncommitted changes'), detail);
  assert.ok(detail.includes(`kept for unmerged work: ${f.retiredCap} (demo: uncommitted changes); ${f.reclaim} (scene kept: demo: uncommitted changes); ${f.retiredGit} (scene kept: demo: uncommitted changes)`), detail);
  exists(true, f.retiredCap, repo, f.retiredGit, f.reclaim);
});

test('TestDoctorGitDirsPrunesSceneWhoseWorkTheWorkspaceCarried', T, async () => {
  const f = await fixtureOf(t, true);
  const upstream = reposClone(t, f.ws, 'demo', 'main');
  const repo = join(f.retiredCap, 'repos', 'demo');
  mkdirSync(dirname(repo), { recursive: true });
  fixGit(f.ws, 'clone', '-q', upstream, repo);
  fixGit(repo, 'remote', 'remove', 'origin');
  age(f.retiredCap);
  const { status, detail } = await retention(f, '--prune-capsules');
  assert.equal(status, 'pass', detail);
  assert.ok(detail.includes('pruned 2: ') && detail.includes('slimmed 1 ') && !detail.includes('kept for unmerged work'), detail);
  exists(false, f.reclaim, f.retiredGit, repo);
  assertSlimmed(f.retiredCap);
  exists(true, upstream);
});

test('TestDoctorCapsuleRetentionSlimsWrappedLiveCapsule', T, async () => {
  const f = await fixtureOf(t, true);
  const wrapped = liveCapsule(f, 'demo-3', 'wi_done', true);
  const failed = liveCapsule(f, 'demo-4', 'wi_fresh', true);
  const slim = liveCapsule(f, 'demo-5', 'wi_done', false);
  let row = await retention(f);
  assert.equal(row.status, 'warn');
  for (const w of ['reclaimable 2 (', 'retired 2 (', 'retained 6, ', 'unknown 1 — ', 'slimmed to artifacts/ + capsule.json', 'nothing was deleted']) assert.ok(row.detail.includes(w), `${w}: ${row.detail}`);
  exists(true, join(wrapped, 'repos'), join(wrapped, '.git'));
  const walked: string[] = [];
  gitdirsSeams.measureEntry = (d) => {
    walked.push(d.path);
    return measureDir(d);
  };
  row = await retention(f, '--prune-capsules');
  assert.equal(row.status, 'pass', row.detail);
  assert.ok(row.detail.includes('slimmed 2 to artifacts/ + capsule.json: ') && row.detail.includes(wrapped), row.detail);
  assertSlimmed(wrapped);
  assertSlimmed(slim);
  for (const p of ['.git', '.gitignore', 'repos', 'runtime-state', 'logs', 'session', 'workflows', 'sync']) exists(true, join(failed, p));
  assert.ok(!walked.includes(slim) && !walked.includes(failed), JSON.stringify(walked));
  assert.ok((await retention(f)).detail.includes('reclaimable 0 (0 B)'));
});

test('TestDoctorCapsuleRetentionKeepsWrappedCapsuleWithUnmergedWork', T, async () => {
  const f = await fixtureOf(t, true);
  const dir = liveCapsule(f, 'demo-3', 'wi_done', true);
  execFileSync('git', ['init', '-q'], { cwd: join(dir, 'repos', 'demo'), env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: t.dir() }, stdio: 'ignore' });
  age(dir);
  const { status, detail } = await retention(f, '--prune-capsules');
  assert.equal(status, 'pass', detail);
  assert.ok(detail.includes(dir + ' (demo: uncommitted changes)'), detail);
  for (const p of ['.git', 'repos/demo/README.md', 'runtime-state', 'logs']) exists(true, join(dir, p));
});

test('a tag outside every branch does not keep a done capsule', T, async () => {
  const f = await fixtureOf(t, true);
  const upstream = reposClone(t, f.ws, 'demo', 'main');
  const dir = liveCapsule(f, 'demo-3', 'wi_done', false);
  const repo = join(dir, 'repos', 'demo');
  mkdirSync(dirname(repo), { recursive: true });
  fixGit(f.ws, 'clone', '-q', upstream, repo);
  fixGit(repo, 'checkout', '-q', '--detach');
  fixGit(repo, 'commit', '-q', '--allow-empty', '-m', 'release');
  fixGit(repo, 'tag', 'v0.0.1');
  fixGit(repo, 'checkout', '-q', 'main');
  age(dir);
  const { status, detail } = await retention(f, '--prune-capsules');
  assert.equal(status, 'pass', detail);
  assert.ok(!detail.includes('kept for unmerged work'), detail);
  assertSlimmed(dir);
});

test('failed and canceled tickets lose their repositories after 14 days', T, async () => {
  const f = await fixtureOf(t, true);
  const upstream = reposClone(t, f.ws, 'demo', 'main');
  /** A whole capsule of wi, its clone pushed, 30 days old. */
  const capsule = (name: string, wi: string, change = (_: string) => {}) => {
    const dir = liveCapsule(f, name, wi, true), repo = join(dir, 'repos', 'demo');
    rmSync(repo, { recursive: true });
    fixGit(f.ws, 'clone', '-q', upstream, repo);
    change(repo);
    age(dir);
    return dir;
  };
  const gone = {
    failed: capsule('demo-3', 'wi_fresh'),
    canceled: capsule('demo-4', 'wi_gone'),
    aside: capsule('demo-5.quarantined.1', 'wi_gone'),
    done: capsule('demo-6', 'wi_done'),
  };
  const dirty = capsule('demo-7', 'wi_fresh', repo => writeFileSync(join(repo, 'draft'), 'x'));
  const young = capsule('demo-8', 'wi_gone');
  touch(join(young, 'logs', 'late.log'), new Date());
  utimesSync(young, OLD, OLD);
  const stays = [dirty, young, capsule('demo-9', 'wi_job'), capsule('demo-10', 'wi_ghost'), capsule('demo-11', 'wi_active')];
  const entries = (dir: string) => readdirSync(dir).sort();
  const before = entries(gone.failed);

  const report = await retention(f);
  assert.ok(!/repositories/.test(report.detail), report.detail);
  exists(true, ...[...Object.values(gone), ...stays].map(dir => join(dir, 'repos', 'demo', '.git')));

  const { status, detail } = await retention(f, '--prune-repos');
  assert.equal(status, 'warn', 'the reclaimable ones are still there to prune');
  for (const dir of Object.values(gone)) {
    assert.deepEqual(entries(dir), before.filter(name => name !== 'repos'));
    assert.ok(detail.includes(dir), dir);
  }
  exists(true, join(gone.failed, 'artifacts', 'plan.md'), join(gone.failed, 'session', 'transcript.jsonl'), f.reclaim, f.retiredGit, f.retiredCap, upstream);
  exists(true, ...stays.map(dir => join(dir, 'repos', 'demo', '.git')));
  assert.ok(detail.includes('repositories removed from 4: ') && !detail.includes('nothing was deleted'), detail);
  assert.ok(detail.includes(`repositories kept: ${dirty} (demo: uncommitted changes)`), detail);
  assert.ok((await retention(f, '--prune-repos')).detail.includes('no repositories to remove'));
});

test('no repositories go while the daemon is down', T, async () => {
  const f = await fixtureOf(t, false);
  const dir = liveCapsule(f, 'demo-3', 'wi_gone', true);
  const { detail } = await retention(f, '--prune-repos');
  assert.ok(detail.includes('no repositories to remove'), detail);
  exists(true, join(dir, 'repos', 'demo'));
});

test('TestDoctorCapsuleRetentionSlimsNothingWhileDaemonDown', T, async () => {
  const f = await fixtureOf(t, false);
  const dir = liveCapsule(f, 'demo-3', 'wi_done', true);
  const { status, detail } = await retention(f, '--prune-capsules');
  assert.notEqual(status, 'fail');
  assert.ok(detail.includes('aihub unreachable') && detail.includes('reclaimable 0'), detail);
  for (const p of ['.git', 'repos', 'runtime-state', 'logs', 'session', 'workflows', 'sync']) exists(true, join(dir, p));
});

test('a prune removes the index links whose capsule is gone and leaves the others and the capsules of the data directory', T, async () => {
  const f = await fixtureOf(t, true);
  const index = join(dirname(dirname(f.reclaim)), 'capsules');
  const kept = liveCapsule(f, 'polyforge-7', 'wi_active', false);
  const links = { wi_gone: join(dirname(kept), 'polyforge-8'), wi_active: kept, wi_job: join(dirname(kept), 'polyforge-9') };
  mkdirSync(join(index, 'wi_done', 'artifacts'), { recursive: true });
  for (const [wi, dir] of Object.entries(links)) symlinkSync(dir, join(index, wi));
  await retention(f);
  assert.deepEqual(readdirSync(index).sort(), ['wi_active', 'wi_done', 'wi_gone', 'wi_job'], 'a report removes nothing');
  const { status, detail } = await retention(f, '--prune-capsules');
  assert.equal(status, 'pass', detail);
  assert.deepEqual(readdirSync(index).sort(), ['wi_active', 'wi_done', 'wi_job'], 'wi_job runs now');
  assert.ok(detail.includes(`links to missing capsules removed: ${join(index, 'wi_gone')}`), detail);
  exists(true, kept);
});
