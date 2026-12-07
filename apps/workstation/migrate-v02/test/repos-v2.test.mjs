// carries: apps/workstation/migrate-v02/export-v02.mjs, apps/workstation/migrate-v02/import-v02.mjs, apps/workstation/migrate-v02/manifest.schema.json
// Package v2 (pf-v02-export/2) end to end on synthetic machines: a v0.3 host's workspace whose repositories have a
// file:// remote — a .repo clone with pushed, unpushed and remote-only branches, a tag on an unpushed commit, a stash, a
// tracked edit and an untracked file; a capsule worktree of it; a capsule with its own clone and two worktrees beside it;
// a clone of the same remote in scratch; a clone whose default branch has unpushed commits while its remote moves on; a
// fork with two remotes; a clone whose unpushed commits rest on a commit every remote lost; and a clone whose remote is
// gone for a while — exported by the real export-v02.mjs, then imported by the real import-v02.mjs into a fresh
// workspace: cloned from the remote to the same commits with the unpushed bundle applied (a branch the clone has and that
// diverged kept, the old one under refs/heads/v02/<path>/*), the capsule's commits once, the scratch clone's branch under
// refs/heads/v02/<path>/*, the failed clones named with their bundle and whether a retry helps, the retryable one retried
// by running apply again, the environment snapshot and the credential names handed over, undone.
// Run inside a network namespace: unshare -n sh -c 'ip link set lo up && exec node --test …'.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SCHEMA, gitIn, readPackage, runExport, schemaErrors } from './export-helpers.mjs';
import { importScene, kit, runImport } from './roundtrip-helpers.mjs';
import { scriptSha256 } from '../export-v02.mjs';

const roots = [];
after(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

function put(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

function commitAll(cwd, message) {
  gitIn(cwd, 'add', '-A');
  gitIn(cwd, 'commit', '-q', '-m', message);
}

/** A bare remote at <root>/remotes/<name>.git with one pushed commit on main; answers its file:// URL. */
function remote(root, name) {
  const bare = join(root, 'remotes', `${name}.git`);
  mkdirSync(bare, { recursive: true });
  gitIn(bare, 'init', '-q', '--bare');
  const seed = join(root, `seed-${name}`);
  mkdirSync(seed);
  gitIn(seed, 'init', '-q');
  put(join(seed, 'README.md'), `# ${name}\n`);
  commitAll(seed, 'pushed');
  gitIn(seed, 'push', '-q', bare, 'main');
  return `file://${bare}`;
}

/** One more commit on the remote's main, pushed from its seed clone (the remote moves on after the export). */
function advance(root, name) {
  const seed = join(root, `seed-${name}`);
  put(join(seed, 'later.txt'), 'later\n');
  commitAll(seed, 'pushed later');
  gitIn(seed, 'push', '-q', join(root, 'remotes', `${name}.git`), 'main');
  return gitIn(seed, 'rev-parse', 'HEAD').trim();
}

/** One more commit on main of the bare remote <root>/remotes/<name>.git, pushed from a throwaway clone. */
function advanceBare(root, name) {
  const work = join(root, `advance-${name}`);
  gitIn(root, 'clone', '-q', join(root, 'remotes', `${name}.git`), work);
  put(join(work, 'later.txt'), 'later\n');
  commitAll(work, 'pushed later');
  gitIn(work, 'push', '-q', 'origin', 'main');
  return gitIn(work, 'rev-parse', 'HEAD').trim();
}

function host() {
  const root = mkdtempSync(join(tmpdir(), 'pf-repos-v2-'));
  roots.push(root);
  const f = { root, home: join(root, 'home'), ws: join(root, 'ws'), state: join(root, 'state'), pf: join(root, 'bin', 'pf'), sys: join(root, 'sys') };
  mkdirSync(join(f.state, 'sessions'), { recursive: true });
  mkdirSync(f.home, { recursive: true });
  put(f.pf, '#!/bin/sh\nexit 2\n');
  chmodSync(f.pf, 0o755);
  const repoDir = join(f.ws, '.repo');
  mkdirSync(repoDir, { recursive: true });
  const rev = (cwd, ref) => gitIn(cwd, 'rev-parse', ref).trim();

  // .repo/app: pushed main, unpushed feature (with a tag), a stash, a tracked edit, an untracked file
  f.appUrl = remote(root, 'app');
  const app = join(repoDir, 'app');
  gitIn(repoDir, 'clone', '-q', f.appUrl, 'app');
  gitIn(app, 'branch', 'stale');
  gitIn(app, 'checkout', '-q', '-b', 'feature');
  put(join(app, 'feature.txt'), 'unpushed\n');
  commitAll(app, 'unpushed feature');
  gitIn(app, 'tag', 'v-local', 'feature');
  put(join(app, 'feature.txt'), 'stashed\n');
  gitIn(app, 'stash', '-q');
  put(join(app, 'README.md'), '# app\nlocal edit\n');
  put(join(app, 'notes.txt'), 'untracked\n');
  put(join(app, '.polyforge', 'environment.json'), JSON.stringify({ format: 'pf-environment/1', credentials: [{ name: 'git-host', purpose: 'clone and push app' }] }));
  const wt = join(f.ws, 'capsules', 'app-7', 'repos', 'app');
  gitIn(app, 'worktree', 'add', '-q', '-b', 'wi-7', wt, 'main');
  put(join(wt, 'step.txt'), 'capsule step\n');
  commitAll(wt, 'capsule step');

  // capsules/c9: its own clone of app with two worktrees beside it, each on a branch with an unpushed commit
  const c9 = join(f.ws, 'capsules', 'c9', 'repos');
  mkdirSync(c9, { recursive: true });
  gitIn(c9, 'clone', '-q', f.appUrl, 'app');
  for (const lane of ['a', 'b']) {
    const dir = join(c9, 'lanes', lane);
    gitIn(join(c9, 'app'), 'worktree', 'add', '-q', '-b', `lane-${lane}`, dir, 'main');
    put(join(dir, `${lane}.txt`), `${lane}\n`);
    commitAll(dir, `lane ${lane}`);
  }

  // scratch/tasks/t1/app: another clone of app with an unpushed branch
  const copy = join(f.ws, 'scratch', 'tasks', 't1', 'app');
  mkdirSync(dirname(copy), { recursive: true });
  gitIn(dirname(copy), 'clone', '-q', f.appUrl, 'app');
  gitIn(copy, 'checkout', '-q', '-b', 'experiment');
  put(join(copy, 'exp.txt'), 'experiment\n');
  commitAll(copy, 'experiment');

  // .repo/drift: an unpushed commit on main (its remote moves on after the export)
  f.driftUrl = remote(root, 'drift');
  const drift = join(repoDir, 'drift');
  gitIn(repoDir, 'clone', '-q', f.driftUrl, 'drift');
  put(join(drift, 'local.txt'), 'local\n');
  commitAll(drift, 'local main');

  // .repo/fork: origin is a fork behind upstream; topic starts on upstream's newer commit
  f.upUrl = remote(root, 'up');
  f.forkUrl = `file://${join(root, 'remotes', 'fork.git')}`;
  gitIn(join(root, 'remotes'), 'clone', '-q', '--bare', f.upUrl, 'fork.git');
  advance(root, 'up');
  gitIn(repoDir, 'clone', '-q', f.forkUrl, 'fork');
  const fork = join(repoDir, 'fork');
  gitIn(fork, 'remote', 'add', 'upstream', f.upUrl);
  gitIn(fork, 'fetch', '-q', 'upstream');
  gitIn(fork, 'checkout', '-q', '-b', 'topic', 'upstream/main');
  put(join(fork, 'topic.txt'), 'topic\n');
  commitAll(fork, 'topic');

  // .repo/gone: side was pushed, then got an unpushed commit; the remote loses side after the export
  f.goneUrl = remote(root, 'gone');
  const gone = join(repoDir, 'gone');
  gitIn(repoDir, 'clone', '-q', f.goneUrl, 'gone');
  gitIn(gone, 'checkout', '-q', '-b', 'side');
  put(join(gone, 'side.txt'), 'pushed side\n');
  commitAll(gone, 'pushed side');
  gitIn(gone, 'push', '-q', 'origin', 'side');
  put(join(gone, 'side.txt'), 'unpushed side\n');
  commitAll(gone, 'unpushed side');

  // .repo/lost: an unpushed commit on main; its remote is away during the first apply
  f.lostUrl = remote(root, 'lost');
  const lost = join(repoDir, 'lost');
  gitIn(repoDir, 'clone', '-q', f.lostUrl, 'lost');
  put(join(lost, 'lost.txt'), 'unpushed\n');
  commitAll(lost, 'unpushed lost');

  // .repo/tagged: everything on a branch is pushed; a tag (pushed too) points at a commit on no branch
  f.taggedUrl = remote(root, 'tagged');
  const tagged = join(repoDir, 'tagged');
  gitIn(repoDir, 'clone', '-q', f.taggedUrl, 'tagged');
  gitIn(tagged, 'checkout', '-q', '--detach');
  put(join(tagged, 'release.txt'), 'release\n');
  commitAll(tagged, 'release build');
  gitIn(tagged, 'tag', 'v-old');
  gitIn(tagged, 'push', '-q', 'origin', 'v-old');
  gitIn(tagged, 'checkout', '-q', 'main');

  f.commits = {
    feature: rev(app, 'feature'), main: rev(app, 'main'), stale: rev(app, 'stale'), wi: rev(app, 'wi-7'),
    laneA: rev(join(c9, 'app'), 'lane-a'), laneB: rev(join(c9, 'app'), 'lane-b'), experiment: rev(copy, 'experiment'),
    drift: rev(drift, 'main'), topic: rev(fork, 'topic'), forkMain: rev(fork, 'main'), lost: rev(lost, 'main'), vOld: rev(tagged, 'v-old^{commit}'),
  };
  return f;
}

describe('package v2: repositories travel as remote + commits + unpushed bundle', () => {
  const f = host();
  const flags = ['--state', f.state, '--workspace', f.ws, '--home', f.home, '--pf', f.pf, '--aihub-dir', join(f.root, 'no-aihub'), '--system-root', f.sys];
  const probed = runExport(f, ['probe', ...flags], { cwd: f.ws });
  const exported = runExport(f, ['build', '--expect-sha', scriptSha256(), '--categories', 'repos', '--scratch', 'none', '--harness', 'none', ...flags,
    '--out', join(f.root, 'out')], { cwd: f.ws });
  // after the export: drift's remote moves on, gone's remote loses side, lost's remote is away
  const driftRemote = advance(f.root, 'drift');
  const forkRemote = advanceBare(f.root, 'fork');
  gitIn(join(f.root, 'remotes', 'gone.git'), 'update-ref', '-d', 'refs/heads/side');
  renameSync(join(f.root, 'remotes', 'lost.git'), join(f.root, 'remotes', 'lost.moved'));
  const script = kit();
  let s;
  let manifest;

  it('the probe counts each repository\'s stashes (they do not travel)', { timeout: 60_000 }, () => {
    assert.equal(probed.status, 0, probed.stdout + probed.stderr);
    const byPath = Object.fromEntries(probed.json.repos.map(r => [r.path, r]));
    assert.equal(byPath['.repo/app'].stashes, 1);
    assert.equal(byPath['.repo/drift'].stashes, 0);
    // a tag on a commit no branch holds: whether it was pushed cannot be told offline, so it travels and is named
    assert.equal(byPath['.repo/tagged'].reason, 'unpushed');
    assert.equal(byPath['.repo/tagged'].offBranchTags.count, 1);
    assert.ok(byPath['.repo/tagged'].offBranchTags.bytes > 0);
    assert.equal(byPath['.repo/app'].offBranchTags.count, 0, 'a tag on an unpushed branch commit is not off-branch');
  });

  it('the export is a v2 package that satisfies the schema; a capsule\'s clone and its worktrees carry one bundle', { timeout: 60_000 }, () => {
    assert.equal(exported.status, 0, exported.stdout + exported.stderr);
    manifest = JSON.parse(readPackage(exported.json.package).members[0].data);
    assert.equal(manifest.format, 'pf-v02-export/2');
    assert.deepEqual(schemaErrors(SCHEMA, manifest), []);
    const c9 = manifest.repos.filter(r => r.path.startsWith('capsules/c9/'));
    assert.deepEqual(c9.map(r => [r.path, r.reason, !!r.bundle, r.of, r.head]), [
      ['capsules/c9/repos/app', 'unpushed', true, null, 'main'],
      ['capsules/c9/repos/lanes/a', 'worktree', false, 'capsules/c9/repos/app', 'lane-a'],
      ['capsules/c9/repos/lanes/b', 'worktree', false, 'capsules/c9/repos/app', 'lane-b']]);
    assert.deepEqual(c9[0].refs.map(r => r.name).sort(), ['refs/heads/lane-a', 'refs/heads/lane-b']);
    assert.deepEqual(exported.json.offBranchTags.map(t => [t.path, t.count]), [['.repo/tagged', 1]]);
    assert.ok(manifest.repos.find(r => r.path === '.repo/tagged').refs.some(r => r.name === 'refs/tags/v-old'));
    const app = manifest.repos.find(r => r.path === '.repo/app');
    assert.ok(app.refs.some(r => r.name === 'refs/tags/v-local' && r.oid === f.commits.feature), 'a tag on an unpushed commit travels');
    assert.ok(!app.refs.some(r => r.name === 'refs/stash'));
    s = importScene(exported.json.package);
  });

  it('the preview says per repository what the import does', { timeout: 60_000 }, async () => {
    const { code, out } = await runImport(script, s, 'inspect');
    assert.equal(code, 0, JSON.stringify(out));
    assert.equal(out.package.format, 'pf-v02-export/2');
    assert.deepEqual(out.repos.map(r => [r.path, r.action, r.into]), [
      ['.repo/app', 'clone', null], ['.repo/drift', 'clone', null], ['.repo/fork', 'clone', null], ['.repo/gone', 'clone', null], ['.repo/lost', 'clone', null],
      ['.repo/tagged', 'clone', null],
      ['capsules/app-7/repos/app', 'worktree', '.repo/app'], ['capsules/c9/repos/app', 'fetch', '.repo/app'],
      ['capsules/c9/repos/lanes/a', 'worktree', '.repo/app'], ['capsules/c9/repos/lanes/b', 'worktree', '.repo/app'], ['scratch/tasks/t1/app', 'fetch', '.repo/app']]);
    assert.equal(out.repos[0].from, f.appUrl);
    assert.deepEqual(out.credentials.find(c => c.source === 'declared'), { name: 'git-host', purpose: 'clone and push app', source: 'declared' });
  });

  it('apply clones from the remote to the same commits, applies the bundle, names the clones that failed', { timeout: 120_000 }, async () => {
    const { code, out } = await runImport(script, s, 'apply');
    assert.equal(code, 0, JSON.stringify(out));
    const app = join(s.ws, '.repo', 'app');
    const rev = ref => gitIn(app, 'rev-parse', ref).trim();
    assert.equal(gitIn(app, 'symbolic-ref', '--short', 'HEAD').trim(), 'feature');
    assert.deepEqual([rev('HEAD'), rev('main'), rev('stale'), rev('wi-7'), rev('refs/tags/v-local')], [f.commits.feature, f.commits.main, f.commits.stale, f.commits.wi, f.commits.feature]);
    assert.equal(gitIn(app, 'config', '--get', 'remote.origin.url').trim(), f.appUrl);
    assert.equal(readFileSync(join(app, 'notes.txt'), 'utf8'), 'untracked\n');
    assert.equal(readFileSync(join(app, 'README.md'), 'utf8'), '# app\n', 'the tracked edit stays a diff file, never applied');
    assert.ok(existsSync(join(s.out, 'repos', '.repo', 'app', 'worktree.diff')));
    assert.equal(rev('refs/heads/v02/scratch/tasks/t1/app/experiment'), f.commits.experiment);
    // the capsule's clone brought its worktrees' branches once; no refs for the worktrees themselves
    assert.deepEqual([rev('refs/heads/v02/capsules/c9/repos/app/lane-a'), rev('refs/heads/v02/capsules/c9/repos/app/lane-b')], [f.commits.laneA, f.commits.laneB]);
    assert.equal(gitIn(app, 'for-each-ref', 'refs/heads/v02/capsules/c9/repos/lanes').trim(), '');
    assert.ok(out.report.repos.notes.some(n => n.includes('capsules/c9/repos/lanes/a') && n.includes('lane-a') && n.includes('capsules/c9/repos/app')));
    assert.ok(out.report.repos.notes.some(n => n.includes('capsules/app-7/repos/app') && n.includes('wi-7')));
    // drift: the clone's main is the remote's newer commit, the old host's diverged main kept beside it
    const drift = join(s.ws, '.repo', 'drift');
    assert.equal(gitIn(drift, 'rev-parse', 'main').trim(), driftRemote);
    assert.equal(gitIn(drift, 'rev-parse', 'refs/heads/v02/_repo/drift/main').trim(), f.commits.drift);
    assert.equal(gitIn(drift, 'symbolic-ref', '--short', 'HEAD').trim(), 'main');
    assert.ok(out.report.repos.notes.some(n => n.includes('.repo/drift') && n.includes('refs/heads/v02/_repo/drift/main')));
    // fork: the other remote is added and fetched before the bundle, so its prerequisite is there
    const fork = join(s.ws, '.repo', 'fork');
    assert.equal(gitIn(fork, 'rev-parse', 'topic').trim(), f.commits.topic);
    assert.equal(gitIn(fork, 'config', '--get', 'remote.upstream.url').trim(), f.upUrl);
    assert.equal(gitIn(fork, 'rev-parse', '--abbrev-ref', 'topic@{upstream}').trim(), 'upstream/main');
    // fork's main had nothing unpushed and its remote moved on: the clone's main is the remote's newer commit, said so
    assert.equal(gitIn(fork, 'rev-parse', 'main').trim(), forkRemote);
    assert.ok(out.report.repos.notes.some(n => n.includes('.repo/fork') && n.includes('main') && n.includes('停在远端更新的') && n.includes(forkRemote.slice(0, 12))
      && n.includes(f.commits.forkMain.slice(0, 12))));
    assert.equal(gitIn(join(s.ws, '.repo', 'tagged'), 'rev-parse', 'v-old^{commit}').trim(), f.commits.vOld);
    assert.equal(out.report.repos.cloned, 4);
    assert.equal(out.report.repos.fetched, 2);
    // the failed ones: their bundle copied out, whether a retry helps said
    assert.deepEqual(out.report.repos.failed.map(r => [r.path, r.retry]), [['.repo/gone', false], ['.repo/lost', true]]);
    for (const row of out.report.repos.failed) assert.ok(existsSync(join(s.ws, row.bundle)), `${row.path}'s bundle at ${row.bundle}`);
    assert.match(out.report.repos.failed[0].reason, /依赖/);
    assert.match(out.report.repos.failed[1].reason, /克隆/);
    assert.equal(existsSync(join(s.ws, '.repo', 'lost')), false);
    assert.equal(existsSync(join(s.ws, '.repo', 'gone')), false);
    const snapshot = JSON.parse(readFileSync(join(s.out, 'environment-snapshot.json'), 'utf8'));
    assert.equal(snapshot.format, 'pf-environment-snapshot/1');
    assert.equal(out.report.environment.snapshot, `${s.out.slice(s.ws.length + 1)}/environment-snapshot.json`);
    assert.ok(out.report.credentials.some(c => c.name === 'git-host'));
    const resume = readFileSync(join(s.out, 'RESUME.md'), 'utf8');
    assert.match(resume, /重试有用[\s\S]*\.repo\/lost/);
    assert.match(resume, /重试没用[\s\S]*\.repo\/gone/);
    assert.ok(resume.includes(out.report.repos.failed[0].bundle));
    assert.match(resume, /git-host/);
    // the last step: the rebuild page, which shows the old host's versions from the snapshot
    assert.match(resume, /## 重建环境[\s\S]*⋯ → 重建环境[\s\S]*environment-snapshot\.json/);
  });

  it('running apply again after the cause is fixed retries only the retryable clone', { timeout: 120_000 }, async () => {
    renameSync(join(f.root, 'remotes', 'lost.moved'), join(f.root, 'remotes', 'lost.git'));
    const { code, out } = await runImport(script, s, 'apply');
    assert.equal(code, 0, JSON.stringify(out));
    assert.equal(out.already, 'imported');
    assert.deepEqual(out.retried, { cloned: 1, fetched: 0, failed: [] });
    assert.equal(gitIn(join(s.ws, '.repo', 'lost'), 'rev-parse', 'main').trim(), f.commits.lost, 'main fast-forwards to the unpushed commit');
    assert.deepEqual(out.result.report.repos.failed.map(r => r.path), ['.repo/gone']);
    const again = await runImport(script, s, 'apply');
    assert.equal(again.out.already, 'imported');
    assert.equal(again.out.retried, undefined);
  });

  it('undo removes the clones and the fetched branches', { timeout: 60_000 }, async () => {
    const { code, out } = await runImport(script, s, 'undo');
    assert.equal(code, 0, JSON.stringify(out));
    assert.deepEqual(out.kept, []);
    for (const name of ['app', 'drift', 'fork', 'lost', 'tagged']) assert.equal(existsSync(join(s.ws, '.repo', name)), false, name);
  });
});

/** A v0.3 host whose .repo/app pushed branch side, which the remote then deleted; the local clone fetched with `fetch`. */
function prunedHost(fetch) {
  const root = mkdtempSync(join(tmpdir(), 'pf-repos-pruned-'));
  roots.push(root);
  const f = { root, home: join(root, 'home'), ws: join(root, 'ws'), state: join(root, 'state'), pf: join(root, 'bin', 'pf'), sys: join(root, 'sys') };
  mkdirSync(join(f.state, 'sessions'), { recursive: true });
  mkdirSync(f.home, { recursive: true });
  put(f.pf, '#!/bin/sh\nexit 2\n');
  chmodSync(f.pf, 0o755);
  mkdirSync(join(f.ws, '.repo'), { recursive: true });
  f.appUrl = remote(root, 'app');
  const app = join(f.ws, '.repo', 'app');
  gitIn(join(f.ws, '.repo'), 'clone', '-q', f.appUrl, 'app');
  gitIn(app, 'checkout', '-q', '-b', 'side');
  put(join(app, 'side.txt'), 'only on side\n');
  commitAll(app, 'side work');
  gitIn(app, 'push', '-q', '-u', 'origin', 'side');
  f.side = gitIn(app, 'rev-parse', 'side').trim();
  gitIn(app, 'checkout', '-q', 'main');
  gitIn(join(root, 'remotes', 'app.git'), 'update-ref', '-d', 'refs/heads/side');
  gitIn(app, ...fetch);
  f.flags = ['--state', f.state, '--workspace', f.ws, '--home', f.home, '--pf', f.pf, '--aihub-dir', join(root, 'no-aihub'), '--system-root', f.sys];
  return f;
}

const buildRepos = (f, extra = []) => runExport(f, ['build', '--expect-sha', scriptSha256(), '--categories', 'repos', '--scratch', 'none', '--harness', 'none',
  ...f.flags, '--out', join(f.root, 'out'), ...extra], { cwd: f.ws });

describe('package v2: a branch the remote deleted travels only after a pruning fetch', () => {
  it('the export skill asks for git fetch --prune before the export, and says why', { timeout: 10_000 }, () => {
    const skill = readFileSync(new URL('../skills/export-v02/SKILL.md', import.meta.url), 'utf8');
    assert.match(skill, /`git fetch --prune`/);
    assert.doesNotMatch(skill, /`git fetch` 一次/);
  });

  it('a plain fetch keeps the deleted branch\'s remote record: the export counts its commit as pushed and leaves it out', { timeout: 60_000 }, () => {
    const f = prunedHost(['fetch', '-q']);
    const exported = buildRepos(f);
    assert.equal(exported.status, 0, exported.stdout + exported.stderr);
    const app = JSON.parse(readPackage(exported.json.package).members[0].data).repos.find(r => r.path === '.repo/app');
    assert.deepEqual([app.reason, app.bundle], ['all-pushed-clean', null]);
  });

  it('after git fetch --prune its commit is in the bundle and the import brings the branch back', { timeout: 120_000 }, async () => {
    const f = prunedHost(['fetch', '-q', '--prune']);
    const exported = buildRepos(f);
    assert.equal(exported.status, 0, exported.stdout + exported.stderr);
    const app = JSON.parse(readPackage(exported.json.package).members[0].data).repos.find(r => r.path === '.repo/app');
    assert.equal(app.reason, 'unpushed');
    assert.deepEqual(app.refs, [{ name: 'refs/heads/side', oid: f.side }]);
    const s = importScene(exported.json.package);
    const { code, out } = await runImport(kit(), s, 'apply');
    assert.equal(code, 0, JSON.stringify(out));
    assert.equal(gitIn(join(s.ws, '.repo', 'app'), 'rev-parse', 'side').trim(), f.side);
  });
});

describe('build --test-mark: a test run\'s packages say so in their manifest', () => {
  const f = prunedHost(['fetch', '-q', '--prune']);

  it('the label lands in the manifest\'s test field, which the schema allows', { timeout: 60_000 }, () => {
    const exported = buildRepos(f, ['--test-mark', 'migrate-e2e']);
    assert.equal(exported.status, 0, exported.stdout + exported.stderr);
    const manifest = JSON.parse(readPackage(exported.json.package).members[0].data);
    assert.equal(manifest.test, 'migrate-e2e');
    assert.deepEqual(schemaErrors(SCHEMA, manifest), []);
  });

  it('without it the manifest has no test field', { timeout: 60_000 }, () => {
    const exported = buildRepos(f);
    assert.equal(exported.status, 0, exported.stdout + exported.stderr);
    assert.equal('test' in JSON.parse(readPackage(exported.json.package).members[0].data), false);
  });

  it('a label of another shape is a usage error and writes nothing', { timeout: 60_000 }, () => {
    for (const label of ['Upper', '-lead', 'a b', 'x'.repeat(33), '']) {
      const out = join(f.root, `bad-${label.length}-${label.charCodeAt(0) || 0}`);
      const r = runExport(f, ['build', '--expect-sha', scriptSha256(), '--categories', 'repos', '--scratch', 'none', '--harness', 'none', ...f.flags,
        '--out', out, '--test-mark', label], { cwd: f.ws });
      assert.equal(r.status, 2, `${label}: ${r.stdout}`);
      assert.equal(r.json.error.code, 'usage', label);
      assert.equal(existsSync(out), false, label);
    }
  });
});
