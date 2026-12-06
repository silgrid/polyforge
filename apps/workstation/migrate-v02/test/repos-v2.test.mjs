// carries: apps/workstation/migrate-v02/export-v02.mjs, apps/workstation/migrate-v02/import-v02.mjs, apps/workstation/migrate-v02/manifest.schema.json
// Package v2 (pf-v02-export/2) end to end on synthetic machines: a v0.3 host's workspace whose repositories have a
// file:// remote — a .repo clone with pushed, unpushed and remote-only branches, a tracked edit and an untracked file, a
// capsule worktree of it, a clone of the same remote in scratch, and a clone whose remote is gone — exported by the
// real export-v02.mjs, then imported by the real import-v02.mjs into a fresh workspace: cloned from the remote to the
// same commits with the unpushed bundle applied, the scratch clone's branch under refs/heads/v02/<path>/*, the failed
// clone named and retried by running apply again, the environment snapshot and the credential names handed over, undone.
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

function host() {
  const root = mkdtempSync(join(tmpdir(), 'pf-repos-v2-'));
  roots.push(root);
  const f = { root, home: join(root, 'home'), ws: join(root, 'ws'), state: join(root, 'state'), pf: join(root, 'bin', 'pf'), sys: join(root, 'sys') };
  mkdirSync(join(f.state, 'sessions'), { recursive: true });
  mkdirSync(f.home, { recursive: true });
  put(f.pf, '#!/bin/sh\nexit 2\n');
  chmodSync(f.pf, 0o755);
  f.appUrl = remote(root, 'app');
  f.lostUrl = remote(root, 'lost');
  const app = join(f.ws, '.repo', 'app');
  mkdirSync(dirname(app), { recursive: true });
  gitIn(dirname(app), 'clone', '-q', f.appUrl, 'app');
  gitIn(app, 'branch', 'stale');
  gitIn(app, 'checkout', '-q', '-b', 'feature');
  put(join(app, 'feature.txt'), 'unpushed\n');
  commitAll(app, 'unpushed feature');
  put(join(app, 'README.md'), '# app\nlocal edit\n');
  put(join(app, 'notes.txt'), 'untracked\n');
  put(join(app, '.polyforge', 'environment.json'), JSON.stringify({ format: 'pf-environment/1', credentials: [{ name: 'git-host', purpose: 'clone and push app' }] }));
  gitIn(app, 'worktree', 'add', '-q', '-b', 'wi-7', join(f.ws, 'capsules', 'app-7', 'repos', 'app'), 'main');
  const wt = join(f.ws, 'capsules', 'app-7', 'repos', 'app');
  put(join(wt, 'step.txt'), 'capsule step\n');
  commitAll(wt, 'capsule step');
  const copy = join(f.ws, 'scratch', 'tasks', 't1', 'app');
  mkdirSync(dirname(copy), { recursive: true });
  gitIn(dirname(copy), 'clone', '-q', f.appUrl, 'app');
  gitIn(copy, 'checkout', '-q', '-b', 'experiment');
  put(join(copy, 'exp.txt'), 'experiment\n');
  commitAll(copy, 'experiment');
  gitIn(join(f.ws, '.repo'), 'clone', '-q', f.lostUrl, 'lost');
  f.commits = {
    feature: gitIn(app, 'rev-parse', 'feature').trim(), main: gitIn(app, 'rev-parse', 'main').trim(), stale: gitIn(app, 'rev-parse', 'stale').trim(),
    wi: gitIn(app, 'rev-parse', 'wi-7').trim(), experiment: gitIn(copy, 'rev-parse', 'experiment').trim(), lost: gitIn(join(f.ws, '.repo', 'lost'), 'rev-parse', 'HEAD').trim(),
  };
  return f;
}

describe('package v2: repositories travel as remote + commits + unpushed bundle', () => {
  const f = host();
  const exported = runExport(f, ['build', '--expect-sha', scriptSha256(), '--categories', 'repos', '--scratch', 'none', '--harness', 'none',
    '--state', f.state, '--workspace', f.ws, '--home', f.home, '--pf', f.pf, '--aihub-dir', join(f.root, 'no-aihub'), '--system-root', f.sys,
    '--out', join(f.root, 'out')], { cwd: f.ws });
  // the old machine's remote of `lost` disappears before the import
  renameSync(join(f.root, 'remotes', 'lost.git'), join(f.root, 'remotes', 'lost.moved'));
  const script = kit();
  let s;

  it('the export is a v2 package that satisfies the schema', { timeout: 60_000 }, () => {
    assert.equal(exported.status, 0, exported.stdout + exported.stderr);
    const manifest = JSON.parse(readPackage(exported.json.package).members[0].data);
    assert.equal(manifest.format, 'pf-v02-export/2');
    assert.deepEqual(schemaErrors(SCHEMA, manifest), []);
    s = importScene(exported.json.package);
  });

  it('the preview says per repository what the import does', { timeout: 60_000 }, async () => {
    const { code, out } = await runImport(script, s, 'inspect');
    assert.equal(code, 0, JSON.stringify(out));
    assert.equal(out.package.format, 'pf-v02-export/2');
    assert.deepEqual(out.repos.map(r => [r.path, r.action, r.into]), [
      ['.repo/app', 'clone', null], ['.repo/lost', 'clone', null], ['capsules/app-7/repos/app', 'worktree', '.repo/app'], ['scratch/tasks/t1/app', 'fetch', '.repo/app']]);
    assert.equal(out.repos[0].from, f.appUrl);
    assert.deepEqual(out.credentials.find(c => c.source === 'declared'), { name: 'git-host', purpose: 'clone and push app', source: 'declared' });
  });

  it('apply clones from the remote to the same commits, applies the bundle, names the clone that failed', { timeout: 120_000 }, async () => {
    const { code, out } = await runImport(script, s, 'apply');
    assert.equal(code, 0, JSON.stringify(out));
    const app = join(s.ws, '.repo', 'app');
    const rev = ref => gitIn(app, 'rev-parse', ref).trim();
    assert.equal(gitIn(app, 'symbolic-ref', '--short', 'HEAD').trim(), 'feature');
    assert.deepEqual([rev('HEAD'), rev('main'), rev('stale'), rev('wi-7')], [f.commits.feature, f.commits.main, f.commits.stale, f.commits.wi]);
    assert.equal(gitIn(app, 'config', '--get', 'remote.origin.url').trim(), f.appUrl);
    assert.equal(readFileSync(join(app, 'notes.txt'), 'utf8'), 'untracked\n');
    assert.equal(readFileSync(join(app, 'README.md'), 'utf8'), '# app\n', 'the tracked edit stays a diff file, never applied');
    assert.ok(existsSync(join(s.out, 'repos', '.repo', 'app', 'worktree.diff')));
    assert.equal(rev('refs/heads/v02/scratch/tasks/t1/app/experiment'), f.commits.experiment);
    assert.equal(out.report.repos.cloned, 1);
    assert.equal(out.report.repos.fetched, 1);
    assert.deepEqual(out.report.repos.failed.map(r => r.path), ['.repo/lost']);
    assert.match(out.report.repos.failed[0].reason, /克隆/);
    assert.ok(out.report.repos.notes.some(n => n.includes('capsules/app-7/repos/app') && n.includes('wi-7')));
    assert.equal(existsSync(join(s.ws, '.repo', 'lost')), false);
    const snapshot = JSON.parse(readFileSync(join(s.out, 'environment-snapshot.json'), 'utf8'));
    assert.equal(snapshot.format, 'pf-environment-snapshot/1');
    assert.equal(out.report.environment.snapshot, `${s.out.slice(s.ws.length + 1)}/environment-snapshot.json`);
    assert.ok(out.report.credentials.some(c => c.name === 'git-host'));
    const resume = readFileSync(join(s.out, 'RESUME.md'), 'utf8');
    assert.match(resume, /\.repo\/lost/);
    assert.match(resume, /git-host/);
  });

  it('running apply again after the cause is fixed retries only the failed clone', { timeout: 120_000 }, async () => {
    renameSync(join(f.root, 'remotes', 'lost.moved'), join(f.root, 'remotes', 'lost.git'));
    const { code, out } = await runImport(script, s, 'apply');
    assert.equal(code, 0, JSON.stringify(out));
    assert.equal(out.already, 'imported');
    assert.deepEqual(out.retried, { cloned: 1, fetched: 0, failed: [] });
    assert.equal(gitIn(join(s.ws, '.repo', 'lost'), 'rev-parse', 'HEAD').trim(), f.commits.lost);
    const again = await runImport(script, s, 'apply');
    assert.equal(again.out.already, 'imported');
    assert.equal(again.out.retried, undefined);
  });

  it('undo removes the clones and the fetched branches', { timeout: 60_000 }, async () => {
    const { code, out } = await runImport(script, s, 'undo');
    assert.equal(code, 0, JSON.stringify(out));
    assert.deepEqual(out.kept, []);
    assert.equal(existsSync(join(s.ws, '.repo', 'app')), false);
    assert.equal(existsSync(join(s.ws, '.repo', 'lost')), false);
  });
});
