// rebuildables.test.ts — the "rebuildable artifacts" row, --prune-
// rebuildables and the capsulegc layer, plus the adopt-store, W145 and
// per-Cell retention cases of the capsule rows (polyforge#286 dev.29 C8;
// ports internal/polyforge/capsulegc/capsulegc_test.go and
// internal/polyforge/cli/doctor_rebuildables_test.go,
// doctor_adopt_store_test.go, w145_prune_unmerged_repro_test.go,
// w20_doctor_retention_test.go, same names).

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defaultBranch, parseDeclaration, probe, readCommitted, remove } from '../../src/verbs/doctor/capsulegc.ts';
import { doctorChecks } from '../../src/verbs/doctor/ladder.ts';
import { scratchSeams, ZeroTimeNs } from '../../../workspace/src/index.ts';
import { doctorJSON, fakeStation, find, Temps } from './helpers.ts';
import { age, exists, fixture, liveCapsule, OLD, touch, walk, type Fixture } from './capsulefix.ts';

const t = new Temps();
const savedChange = scratchSeams.changeTime;
afterEach(async () => {
  scratchSeams.changeTime = savedChange;
  await t.cleanup();
});
const T = { timeout: 60_000 };
const env = process.env;

/** Go gcGit / rgcGit: a fixture git command with its own HOME, no system config. */
function g(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: ['ignore', 'pipe', 'pipe'] });
}
const commit = (dir: string, msg: string, ...extra: string[]) => g(dir, '-c', 'user.email=gc@example.com', '-c', 'user.name=gc', 'commit', '-q', '-m', msg, ...extra);
function write(p: string, n: number) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, 'a'.repeat(n));
}

// ---- capsulegc ---------------------------------------------------------------------------

test('TestParseGCDeclaration', T, () => {
  const ok: [string, string[]][] = [
    ['# the only rebuildable products of this repository\n\nrebuild_dir=build/dist\nrebuild_dir=vendor/deps\n', ['build/dist', 'vendor/deps']],
    ['rebuild_dir=.cache\n', ['.cache']],
    ['# nothing declared\n\n', []],
  ];
  for (const [raw, want] of ok) assert.deepEqual(parseDeclaration(raw), want, raw);
  const bad: [string, string][] = [
    ['rebuild_dir=build\nkeep_dir=secrets\n', 'keep_dir'], ['rebuild_dir\n', 'rebuild_dir'], ['rebuild_dir=\n', 'rebuild_dir='], ['rebuild_dir=/etc\n', '/etc'],
    ['rebuild_dir=../outside\n', '../outside'], ['rebuild_dir=.\n', '.'], ['rebuild_dir=build/\n', 'build/'], ['rebuild_dir=./build\n', './build'],
    ['rebuild_dir=build dist\n', 'build dist'], ['rebuild_dir=build\nrebuild_dir=build\n', 'build'], ['rebuild_dir=build\nrebuild_dir=build/dist\n', 'build/dist'],
  ];
  for (const [raw, frag] of bad) assert.throws(() => parseDeclaration(raw), (e: Error) => e.message.includes(frag) && e.message.startsWith('capsule-gc declaration line '), raw);
  assert.throws(() => parseDeclaration('rebuild_dir=build\nkeep_dir=secrets\n'), { message: 'capsule-gc declaration line 2 (keep_dir=secrets): not a rebuild_dir line' });
});

/** Go newGCClone: a clone of a fresh repo whose one commit carries conf as the declaration ("" = none). */
function gcClone(conf: string): string {
  const src = t.dir();
  g(src, '-c', 'init.defaultBranch=main', 'init', '-q');
  if (conf !== '') {
    mkdirSync(join(src, '.polyforge'), { recursive: true });
    writeFileSync(join(src, '.polyforge', 'capsule-gc.conf'), conf);
    g(src, 'add', '.polyforge/capsule-gc.conf');
  }
  commit(src, 'the declaration', '--allow-empty');
  const parent = t.dir();
  g(parent, 'clone', '--quiet', src, join(parent, 'clone'));
  return join(parent, 'clone');
}

test('TestReadGCDeclarationFromCommittedRef', T, async () => {
  const clone = gcClone('rebuild_dir=build/dist\nrebuild_dir=vendor/deps\n');
  const sha = g(clone, 'rev-parse', 'origin/main').trim();
  assert.deepEqual(await readCommitted(env, clone, ''), { dirs: ['build/dist', 'vendor/deps'], ref: 'origin/main', sha });
  writeFileSync(join(clone, '.polyforge', 'capsule-gc.conf'), 'rebuild_dir=everything\n');
  assert.deepEqual((await readCommitted(env, clone, ''))!.dirs, ['build/dist', 'vendor/deps'], 'a working tree never authorizes');
  execFileSync('rm', ['-rf', join(clone, '.polyforge')]);
  assert.deepEqual((await readCommitted(env, clone, ''))!.dirs, ['build/dist', 'vendor/deps']);
  assert.equal(await readCommitted(env, gcClone(''), ''), null, 'no declaration is no error');
  await assert.rejects(readCommitted(env, gcClone('rebuild_dir=build\nkeep_dir=x\n'), ''), /keep_dir/);
  const head = g(clone, 'rev-parse', 'HEAD').trim();
  assert.deepEqual(await readCommitted(env, clone, 'HEAD'), { dirs: ['build/dist', 'vendor/deps'], ref: 'HEAD', sha: head });
  assert.equal(await defaultBranch(env, clone), 'origin/main');
  const bare = t.dir();
  g(bare, 'init', '-q');
  await assert.rejects(defaultBranch(env, bare), /^Error: git \[symbolic-ref --short refs\/remotes\/origin\/HEAD\]: /);
  await assert.rejects(readCommitted(env, t.dir(), ''), /git \[symbolic-ref/);
});

/** Go newGCProbeRepo: a clone whose commit carries gitignore and a tracked README.md. */
function probeRepo(gitignore: string): string {
  const clone = gcClone('');
  writeFileSync(join(clone, '.gitignore'), gitignore);
  writeFileSync(join(clone, 'README.md'), 'tracked\n');
  g(clone, 'add', '.gitignore', 'README.md');
  commit(clone, 'the ignore');
  return clone;
}

test('TestGCDeclaredDirProbe', T, async () => {
  let clone = probeRepo('build/\n');
  write(join(clone, 'build', 'dist', 'app.bin'), 100);
  write(join(clone, 'build', 'dist', 'nested', 'lib.bin'), 50);
  symlinkSync(join(clone, 'README.md'), join(clone, 'build', 'dist', 'link'));
  assert.deepEqual(await probe(env, clone, 'build/dist'), { rel: 'build/dist', size: 150, skip: '' });
  clone = probeRepo('build/\n');
  write(join(clone, 'build', 'dist', 'forced.bin'), 10);
  g(clone, 'add', '-f', 'build/dist/forced.bin');
  assert.equal((await probe(env, clone, 'build/dist'))!.skip, 'tracked files under it');
  clone = probeRepo('');
  write(join(clone, 'build', 'dist', 'work.txt'), 10);
  assert.equal((await probe(env, clone, 'build/dist'))!.skip, 'untracked files not ignored under it');
  clone = probeRepo('build/\n');
  mkdirSync(join(clone, 'build', 'dist', 'inner'), { recursive: true });
  g(join(clone, 'build', 'dist', 'inner'), 'init', '-q');
  assert.equal((await probe(env, clone, 'build/dist'))!.skip, 'a nested repository under it');
  clone = probeRepo('build/\n');
  const outside = t.dir();
  write(join(outside, 'dist', 'x.bin'), 5);
  symlinkSync(outside, join(clone, 'build'));
  assert.equal((await probe(env, clone, 'build/dist'))!.skip, 'a symlinked path component');
  clone = probeRepo('');
  assert.equal((await probe(env, clone, '.git/objects'))!.skip, "the repository's own git metadata");
  assert.equal(await probe(env, probeRepo(''), 'missing/dir'), null);
  const plain = t.dir();
  mkdirSync(join(plain, 'build'));
  await assert.rejects(probe(env, plain, 'build'), /git \[ls-files -z -- build\]/);
});

test('TestGCDeclaredDirRemove', T, async () => {
  const clone = probeRepo('build/\n');
  write(join(clone, 'build', 'dist', 'app.bin'), 100);
  write(join(clone, 'build', 'dist', 'nested', 'lib.bin'), 50);
  symlinkSync(join(clone, 'README.md'), join(clone, 'build', 'dist', 'link'));
  const status = g(clone, 'status', '--porcelain');
  const unpushed = g(clone, 'rev-list', '--all', '--not', '--remotes');
  const head = g(clone, 'rev-parse', 'HEAD').trim();
  remove(clone, 'build/dist');
  assert.throws(() => lstatSync(join(clone, 'build', 'dist')));
  lstatSync(join(clone, 'README.md'));
  lstatSync(join(clone, '.git'));
  assert.equal(g(clone, 'status', '--porcelain'), status);
  assert.equal(g(clone, 'rev-list', '--all', '--not', '--remotes'), unpushed);
  assert.equal(g(clone, 'rev-parse', 'HEAD').trim(), head);
  remove(clone, 'build/dist'); // idempotent
  const outside = join(dirname(clone), 'outside');
  write(join(outside, 'keep.txt'), 5);
  assert.throws(() => remove(clone, '../outside'), /path escapes from parent/);
  lstatSync(join(outside, 'keep.txt'));
});

// ---- the rebuildable artifacts row ------------------------------------------------------------

/** Go rgcSrc: a repo carrying .gitignore (cache/), README.md and the declaration conf ("" = none). */
function rgcSrc(conf: string): string {
  const src = t.dir();
  g(src, '-c', 'init.defaultBranch=main', 'init', '-q');
  const add = ['add', '.gitignore', 'README.md'];
  if (conf !== '') {
    mkdirSync(join(src, '.polyforge'), { recursive: true });
    writeFileSync(join(src, '.polyforge', 'capsule-gc.conf'), conf);
    add.push('.polyforge/capsule-gc.conf');
  }
  writeFileSync(join(src, '.gitignore'), 'cache/\n');
  writeFileSync(join(src, 'README.md'), 'tracked\n');
  g(src, ...add);
  commit(src, 'the declaration');
  return src;
}
const rgcView = (f: Fixture, src: string, name: string) => {
  mkdirSync(join(f.ws, '.repo'), { recursive: true });
  g(f.ws, 'clone', '--quiet', src, join(f.ws, '.repo', name));
  return join(f.ws, '.repo', name);
};
function rgcCapsule(f: Fixture, name: string, wi: string, src: string, repo: string): string {
  const dir = liveCapsule(f, name, wi, false);
  touch(join(dir, '.git'));
  const clone = join(dir, 'repos', repo);
  mkdirSync(dirname(clone), { recursive: true });
  g(dirname(clone), 'clone', '--quiet', src, clone);
  return dir;
}
const rebuildables = async (f: Fixture, ...args: string[]) => find((await doctorJSON(f.env, ...args)).doc, 'rebuildable artifacts');

/** Go rgcTreeSnapshot: every path under root with its kind (a file's size and sha256). */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of walk(root)) {
    const st = lstatSync(p);
    out[p] = st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'symlink->' + readlinkSync(p) : `file ${st.size} ${createHash('sha256').update(readFileSync(p)).digest('hex')}`;
  }
  return out;
}

test('TestDoctorRebuildablesReportOnlyByDefault', T, async () => {
  const f = await fixture(t, true);
  const src = rgcSrc('rebuild_dir=cache\n');
  rgcView(f, src, 'demo');
  const wrapped = rgcCapsule(f, 'demo-3', 'wi_done', src, 'demo');
  write(join(wrapped, 'repos', 'demo', 'cache', 'app.bin'), 100);
  const running = rgcCapsule(f, 'demo-4', 'wi_active', src, 'demo');
  write(join(running, 'repos', 'demo', 'cache', 'app.bin'), 50);
  const held = rgcCapsule(f, 'demo-5', 'wi_job', src, 'demo');
  write(join(held, 'repos', 'demo', 'cache', 'app.bin'), 50);
  const { status, detail } = await rebuildables(f);
  assert.equal(status, 'warn');
  for (const w of ['100 B', '--prune-rebuildables', 'nothing was deleted', 'the work item is running', 'held by a daemon job']) assert.ok(detail.includes(w), `${w}: ${detail}`);
  exists(true, ...[wrapped, running, held].map((d) => join(d, 'repos', 'demo', 'cache', 'app.bin')));
  const names = doctorChecks.map((d) => d.name);
  assert.equal(names.indexOf('rebuildable artifacts'), names.indexOf('capsule retention') + 1);
});

test('TestDoctorRebuildablesPruneRemovesDeclaredDirs', T, async () => {
  const f = await fixture(t, true);
  const src = rgcSrc('rebuild_dir=cache\n');
  const view = rgcView(f, src, 'demo');
  const blank = rgcSrc('');
  rgcView(f, blank, 'declaredless');
  const wrapped = rgcCapsule(f, 'demo-3', 'wi_done', src, 'demo');
  write(join(wrapped, 'repos', 'demo', 'cache', 'app.bin'), 100);
  const clone = join(wrapped, 'repos', 'demo');
  const status = g(clone, 'status', '--porcelain');
  const head = g(clone, 'rev-parse', 'HEAD').trim();
  const sha = g(view, 'rev-parse', 'origin/main').trim();
  const noview = rgcCapsule(f, 'demo-7', 'wi_done', blank, 'other');
  write(join(noview, 'repos', 'other', 'cache', 'app.bin'), 100);
  const undeclared = rgcCapsule(f, 'demo-8', 'wi_done', blank, 'declaredless');
  write(join(undeclared, 'repos', 'declaredless', 'cache', 'app.bin'), 100);
  const gone = rgcCapsule(f, 'demo-12', 'wi_gone', src, 'demo');
  write(join(gone, 'repos', 'demo', 'cache', 'app.bin'), 100);
  let aside = rgcCapsule(f, 'demo-13', 'wi_done', src, 'demo');
  write(join(aside, 'repos', 'demo', 'cache', 'app.bin'), 100);
  renameSync(aside, aside + '.quarantined.abc');
  aside += '.quarantined.abc';
  let row = await rebuildables(f, '--prune-rebuildables');
  assert.equal(row.status, 'pass', row.detail);
  for (const w of ['removed 3: ', join(wrapped, 'repos', 'demo', 'cache'), join(gone, 'repos', 'demo', 'cache'), join(aside, 'repos', 'demo', 'cache'), 'declared at origin/main ' + sha, 'the declaration could not be read']) {
    assert.ok(row.detail.includes(w), `${w}: ${row.detail}`);
  }
  exists(false, ...[wrapped, gone, aside].map((d) => join(d, 'repos', 'demo', 'cache')));
  for (const d of [gone, aside, wrapped]) exists(true, join(d, 'repos', 'demo', 'README.md'), join(d, 'artifacts', 'plan.md'), join(d, 'capsule.json'), join(d, '.git'));
  exists(true, join(noview, 'repos', 'other', 'cache', 'app.bin'), join(undeclared, 'repos', 'declaredless', 'cache', 'app.bin'));
  assert.equal(g(clone, 'status', '--porcelain'), status);
  assert.equal(g(clone, 'rev-parse', 'HEAD').trim(), head);
  row = await rebuildables(f, '--prune-rebuildables');
  assert.equal(row.status, 'pass');
  assert.ok(row.detail.includes('nothing to remove'), row.detail);
});

test('TestDoctorRebuildablesProtectsTheLive', T, async (tt) => {
  const f = await fixture(t, true);
  const src = rgcSrc('rebuild_dir=cache\n');
  rgcView(f, src, 'demo');
  const protectedCaps: [string, string, string][] = [
    ['wi_active', 'demo-4', 'the work item is running'], ['wi_queued', 'demo-9', 'the work item is ready'], ['wi_blocked', 'demo-10', 'the work item is parked'],
    ['wi_paused', 'demo-11', 'the work item is paused'], ['wi_job', 'demo-5', 'held by a daemon job'],
  ];
  const snaps = new Map<string, [string, Record<string, string>]>();
  for (const [wi, name, phrase] of protectedCaps) {
    const dir = rgcCapsule(f, name, wi, src, 'demo');
    write(join(dir, 'repos', 'demo', 'cache', 'app.bin'), 50);
    snaps.set(dir, [phrase, snapshot(dir)]);
  }
  const unpushed = rgcCapsule(f, 'demo-6', 'wi_fresh', src, 'demo');
  const clone = join(unpushed, 'repos', 'demo');
  write(join(clone, 'work.txt'), 10);
  g(clone, 'add', 'work.txt');
  commit(clone, 'local work');
  write(join(clone, 'cache', 'app.bin'), 100);
  const before = [g(clone, 'status', '--porcelain'), g(clone, 'rev-parse', 'HEAD'), g(clone, 'rev-list', '--all', '--not', '--remotes')];
  const { status, detail } = await rebuildables(f, '--prune-rebuildables');
  assert.equal(status, 'pass', detail);
  for (const [dir, [phrase, snap]] of snaps) {
    assert.deepEqual(snapshot(dir), snap, `${dir} moved under the prune`);
    assert.ok(detail.includes(dir + ': ' + phrase), `${dir}: ${phrase}`);
  }
  exists(true, join(clone, 'work.txt'));
  exists(false, join(clone, 'cache'));
  assert.deepEqual([g(clone, 'status', '--porcelain'), g(clone, 'rev-parse', 'HEAD'), g(clone, 'rev-list', '--all', '--not', '--remotes')], before);
  await tt.test('nothing moves while the daemon is down', async () => {
    const f2 = await fixture(t, false);
    const src2 = rgcSrc('rebuild_dir=cache\n');
    rgcView(f2, src2, 'demo');
    const wrapped = rgcCapsule(f2, 'demo-3', 'wi_done', src2, 'demo');
    write(join(wrapped, 'repos', 'demo', 'cache', 'app.bin'), 100);
    const row = await rebuildables(f2, '--prune-rebuildables');
    assert.ok(row.detail.includes("the work item's aihub state could not be read"), row.detail);
    exists(true, join(wrapped, 'repos', 'demo', 'cache', 'app.bin'));
  });
});

// ---- the adopt store, W145, the per-Cell retention ------------------------------------------------

test('TestDoctorPrunesTheAdoptStoreOfACanceledTicket', T, async () => {
  const f = await fixture(t, true);
  const adopt = join(f.env.POLYFORGE_DATA_DIR!, 'cells', 'default', 'adopt');
  const [canceled, queued, held, staging] = ['wi_gone.git', 'wi_queued.git', 'wi_job.git', '.staging-crash'].map((n) => join(adopt, n));
  for (const d of [canceled!, queued!, held!, staging!]) touch(join(d, 'objects', 'blob'));
  age(adopt);
  let row = find((await doctorJSON(f.env)).doc, 'capsule retention');
  for (const w of ['reclaimable 2 (', 'retired 2 (', 'retained 6, ', 'unknown 1 ', 'adopt']) assert.ok(row.detail.includes(w), `${w}: ${row.detail}`);
  exists(true, canceled!, queued!, held!, staging!);
  row = find((await doctorJSON(f.env, '--prune-capsules')).doc, 'capsule retention');
  assert.ok(row.detail.includes('pruned 3: ') && row.detail.includes(canceled!), row.detail);
  exists(false, canceled!);
  exists(true, queued!, held!, staging!);
});

test('TestW145PruneKeepsSetAsideCapsuleWithUnmergedCommits', T, async () => {
  const wi = 'wi_w145';
  const st = await fakeStation(t, {
    status: () => '{"machine_id":"m-g","jobs":[],"queue":{}}',
    hub: ({ path }) => {
      if (path === '/api/v1/work-items') return { body: `{"items":[{"id":"${wi}","status":"failed"}],"total":1}` };
      if (path === '/api/v1/work-items/' + wi) return { body: `{"id":"${wi}","status":"failed"}` };
      if (path.endsWith('/ready-queue')) return { body: '{"project":"polyforge","items":[],"running":[],"paused":[]}' };
      return { body: '{}' };
    },
  });
  const { machine } = await import('./helpers.ts');
  const m = machine(t, st.socket, ['polyforge']);
  const capsuleDir = join(m.ws.polyforge!, 'capsules', 'polyforge-123.quarantined.w145');
  const repoDir = join(capsuleDir, 'repos', 'demo');
  mkdirSync(repoDir, { recursive: true });
  const w145 = (dir: string, ...a: string[]) => g(dir, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=w145', '-c', 'user.email=w145@example.invalid', '-c', 'init.defaultBranch=main', ...a);
  w145(repoDir, 'init');
  w145(repoDir, 'commit', '--allow-empty', '-m', 'implementation head nobody ever merged');
  writeFileSync(join(capsuleDir, 'capsule.json'), `{"work_item_id":"${wi}"}`);
  const gitDir = join(m.env.POLYFORGE_DATA_DIR!, 'cells', 'default', 'git', wi + '.git.quarantined.w145');
  mkdirSync(gitDir, { recursive: true });
  w145(gitDir, 'init', '--bare');
  age(capsuleDir);
  age(gitDir);
  const row = find((await doctorJSON(m.env, '--prune-capsules')).doc, 'capsule retention');
  exists(true, capsuleDir, join(repoDir, '.git'), gitDir);
  assert.ok(row.detail.includes(`${capsuleDir} (demo: commits on no remote-tracking ref (unreadable fresher .repo view: `), row.detail);
});

/** Go w20RetentionFixture: two Cells (default, alpha), one station whose /aihub answers per Cell. */
async function w20Retention() {
  const root = t.dir('c8-w20r-');
  const cfgDir = join(root, 'xdg', 'polyforge');
  const [wsD, wsA] = [join(root, 'wsd'), join(root, 'wsa')];
  for (const d of [cfgDir, wsD, wsA]) mkdirSync(d, { recursive: true });
  const reads: Record<string, string[]> = { '': [], alpha: [] };
  const st = await fakeStation(t, {
    status: (p) => (p === '' || p === 'alpha' ? '{"machine_id":"m","jobs":[],"queue":{},"reload":{}}' : undefined),
    hub: ({ path, profile }) => {
      const m = /^\/api\/v1\/work-items\/(wi_.+)$/.exec(path);
      if (m) {
        reads[profile]?.push(m[1]!);
        return { body: `{"id":"${m[1]}","status":"done"}` };
      }
      if (path === '/api/v1/work-items' || path === '/api/v1/projects') return { body: '{"items":[]}' };
      return { body: '{"items":[]}' };
    },
  });
  const mem = (ws: string) => `\n[memory_policy."${ws}".default]\nrecord = ["r"]\n`;
  writeFileSync(join(cfgDir, 'cli.toml'), `server = "http://d.invalid"\napi_key = "k"\ndaemon_socket = "${st.socket}"\n\n[workspace."${wsD}"]\nprojects = ["dproj"]\n${mem(wsD)}`);
  writeFileSync(join(cfgDir, 'cli-alpha.toml'), `server = "http://a.invalid"\napi_key = "ka"\n\n[workspace."${wsA}"]\nprojects = ["aproj"]\n${mem(wsA)}`);
  return { env: { XDG_CONFIG_HOME: join(root, 'xdg'), HOME: join(root, 'home'), POLYFORGE_DATA_DIR: join(root, 'data'), PATH: process.env.PATH ?? '' }, data: join(root, 'data'), reads, wsD, wsA };
}

test('TestW20DoctorCellRetention', T, async () => {
  const { env: e, data, reads } = await w20Retention();
  const defGit = join(data, 'cells', 'default', 'git');
  const alphaGit = join(data, 'cells', 'alpha', 'git');
  const legacyGit = join(data, 'git');
  for (const d of [join(defGit, 'wi_d.git'), join(alphaGit, 'wi_a.git'), join(legacyGit, 'wi_old.git')]) {
    mkdirSync(join(d, 'objects'), { recursive: true });
    age(d);
  }
  let doc = (await doctorJSON(e)).doc;
  const d = find(doc, 'capsule retention', 'default');
  const a = find(doc, 'capsule retention', 'alpha');
  assert.deepEqual([d.status, a.status], ['warn', 'warn']);
  assert.ok(d.detail.includes(defGit) && d.detail.includes('reclaimable 1 ('), d.detail);
  assert.ok(a.detail.includes(alphaGit) && a.detail.includes('reclaimable 1 ('), a.detail);
  assert.ok(!d.detail.includes(legacyGit + ' ') && !a.detail.includes(legacyGit + ' '), 'the retired root is never reported');
  assert.deepEqual([[...new Set(reads[''])], [...new Set(reads.alpha)]], [['wi_d'], ['wi_a']], 'per-Cell work item reads');
  doc = (await doctorJSON(e, '--prune-capsules')).doc;
  assert.ok(find(doc, 'capsule retention', 'default').detail.includes('pruned 1: ' + join(defGit, 'wi_d.git')));
  assert.ok(find(doc, 'capsule retention', 'alpha').detail.includes('pruned 1: ' + join(alphaGit, 'wi_a.git')));
  exists(false, join(defGit, 'wi_d.git'), join(alphaGit, 'wi_a.git'));
  exists(true, legacyGit);
});

test('TestW20DoctorPruneScratchEveryCell', T, async () => {
  scratchSeams.changeTime = () => ZeroTimeNs;
  const { env: e, wsD, wsA } = await w20Retention();
  for (const ws of [wsD, wsA]) {
    touch(join(ws, 'scratch', 'raw', 'old-b', 'data.bin'));
    age(join(ws, 'scratch', 'raw', 'old-b'));
  }
  const doc = (await doctorJSON(e, '--prune-scratch')).doc;
  assert.ok(find(doc, 'workspace scratch', 'default').detail.includes('pruned 1 batch(es) past retention: ' + join(wsD, 'scratch', 'raw', 'old-b')));
  assert.ok(find(doc, 'workspace scratch', 'alpha').detail.includes('pruned 1 batch(es) past retention: ' + join(wsA, 'scratch', 'raw', 'old-b')));
  exists(false, join(wsD, 'scratch', 'raw', 'old-b'), join(wsA, 'scratch', 'raw', 'old-b'));
  assert.ok(readdirSync(join(wsD, 'scratch')).includes('raw'));
  assert.ok(OLD.getTime() < Date.now());
});
