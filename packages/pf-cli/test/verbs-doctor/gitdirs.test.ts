// gitdirs.test.ts — the "capsule retention" row and --prune-capsules
// (polyforge#286 dev.29 C8; ports internal/polyforge/cli/
// doctor_gitdirs_test.go, same names): what is reclaimable, retired,
// retained or unknown, what a prune slims or deletes, that the station down
// prunes nothing, that the aihub reads stay bounded and only prune
// candidates are walked, and that a scene carrying unmerged work is kept.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitdirsSeams, measureDir, type RetainedDir } from '../../src/verbs/doctor/gitdirs.ts';
import { deadSocket, doctorJSON, fakeStation, find, machine, Temps, type Seen } from './helpers.ts';
import { reposClone, git as fixGit } from './gitfix.ts';

const t = new Temps();
const savedMeasure = gitdirsSeams.measureEntry;
afterEach(async () => {
  gitdirsSeams.measureEntry = savedMeasure;
  await t.cleanup();
});
const T = { timeout: 60_000 };
const OLD = new Date(Date.now() - 30 * 24 * 3600 * 1000);

/** Every path under root (root included), deepest first. */
function walk(root: string): string[] {
  const out: string[] = [];
  const rec = (p: string) => {
    let ents;
    try {
      ents = readdirSync(p, { withFileTypes: true });
    } catch {
      ents = [];
    }
    for (const e of ents) {
      const c = join(p, e.name);
      if (e.isDirectory()) rec(c);
      out.push(c);
    }
  };
  rec(root);
  out.push(root);
  return out;
}
const age = (root: string, at = OLD) => {
  for (const p of walk(root)) utimesSync(p, at, at);
};
function touch(p: string, at = OLD) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, 'x');
  utimesSync(p, at, at);
}

/** Go newGitDirsFixture. */
async function fixture(daemonUp: boolean) {
  const states: Record<string, string> = {
    wi_done: 'wrapped', wi_fresh: 'failed', wi_active: 'running', wi_job: 'canceled', wi_queued: 'queued', wi_blocked: 'blocked', wi_paused: 'paused', wi_gone: 'canceled',
  };
  const unlisted = new Set<string>();
  let socket = deadSocket(t);
  let seen: Seen[] = [];
  if (daemonUp) {
    const st = await fakeStation(t, {
      status: () => '{"machine_id":"m-g","jobs":[{"work_item_id":"wi_job","status":"running"}],"queue":{}}',
      hub: ({ path, query }) => {
        if (path === '/api/v1/work-items') {
          const items = query.get('project') === 'polyforge' ? Object.entries(states).filter(([id]) => !unlisted.has(id)).map(([id, s]) => `{"id":"${id}","status":"${s}"}`) : [];
          return { body: `{"items":[${items.join(',')}],"total":${items.length}}` };
        }
        const m = /^\/api\/v1\/work-items\/(.+)$/.exec(path);
        if (m) {
          const s = states[m[1]!];
          return s ? { body: `{"id":"${m[1]}","status":"${s}"}` } : { status: 404, body: '{"code":"CORE-404","detail":"no such work item"}' };
        }
        if (path.endsWith('/ready-queue')) return { body: '{"project":"polyforge","items":[],"running":[],"paused":[]}' };
        return { body: '{}' };
      },
    });
    socket = st.socket;
    seen = st.seen;
  }
  const m = machine(t, socket, ['polyforge']);
  const ws = m.ws.polyforge!;
  const gitRoot = join(m.env.POLYFORGE_DATA_DIR!, 'cells', 'default', 'git');
  const f = {
    env: m.env, ws, seen, unlisted,
    reclaim: join(gitRoot, 'wi_done.git'),
    retiredGit: join(gitRoot, 'wi_done.git.quarantined.abc'),
    retiredCap: join(ws, 'capsules', 'polyforge-1.quarantined.abc'),
    fresh: join(gitRoot, 'wi_fresh.git'),
    active: join(gitRoot, 'wi_active.git'),
    job: join(gitRoot, 'wi_job.git'),
    ghost: join(gitRoot, 'wi_ghost.git'),
    activeCap: join(ws, 'capsules', 'polyforge-2.quarantined.def'),
    askpass: join(gitRoot, 'askpass'),
  };
  for (const d of [f.reclaim, f.retiredGit, f.fresh, f.active, f.job, f.ghost, f.askpass]) touch(join(d, 'objects', 'blob'));
  touch(join(f.retiredCap, 'capsule.json'));
  writeFileSync(join(f.retiredCap, 'capsule.json'), '{"work_item_id":"wi_done"}');
  touch(join(f.retiredCap, 'artifacts', 'plan.md'));
  touch(join(f.retiredCap, 'runtime-state', 'execution.json'));
  touch(join(f.activeCap, 'capsule.json'));
  writeFileSync(join(f.activeCap, 'capsule.json'), '{"work_item_id":"wi_active"}');
  for (const root of [gitRoot, join(ws, 'capsules')]) for (const p of walk(root)) if (!p.startsWith(f.fresh)) utimesSync(p, OLD, OLD);
  return f;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const exists = (want: boolean, ...paths: string[]) => {
  for (const p of paths) assert.equal(existsSync(p), want, `${p} exists, want ${want}`);
};
const assertSlimmed = (dir: string) => {
  assert.deepEqual(readdirSync(dir).sort(), ['artifacts', 'capsule.json']);
  exists(true, join(dir, 'artifacts', 'plan.md'));
};
const retention = async (f: Fixture, ...args: string[]) => find((await doctorJSON(f.env, ...args)).doc, 'capsule retention');

test('TestDoctorGitDirsReportOnlyByDefault', T, async () => {
  const f = await fixture(true);
  const { status, detail } = await retention(f);
  assert.equal(status, 'warn');
  for (const w of ['reclaimable 1 (', 'retired 2 (', 'retained 4, ', 'unknown 1 — ', '--prune-capsules', 'nothing was deleted']) assert.ok(detail.includes(w), `${w}: ${detail}`);
  assert.ok(!detail.includes('quarantine'), detail);
  exists(true, f.reclaim, f.retiredGit, f.retiredCap, f.fresh, f.active, f.job, f.ghost, f.activeCap, f.askpass);
});

test('TestDoctorGitDirsPruneRemovesOnlyTerminalPastRetention', T, async () => {
  const f = await fixture(true);
  const { status, detail } = await retention(f, '--prune-capsules');
  assert.equal(status, 'pass', detail);
  assert.ok(detail.includes('pruned 2: ') && detail.includes('slimmed 1 to artifacts/ + capsule.json: ' + f.retiredCap), detail);
  for (const p of [f.reclaim, f.retiredGit]) assert.ok(detail.includes(p), p);
  exists(false, f.reclaim, f.retiredGit, join(f.retiredCap, 'runtime-state'));
  assertSlimmed(f.retiredCap);
  exists(true, f.fresh, f.active, f.job, f.ghost, f.activeCap, f.askpass);
});

test('TestDoctorGitDirsPruneNothingWhileDaemonDown', T, async () => {
  const f = await fixture(false);
  const { status, detail } = await retention(f, '--prune-capsules');
  assert.notEqual(status, 'fail');
  assert.ok(detail.includes('aihub unreachable') && detail.includes('reclaimable 0'), detail);
  exists(true, f.reclaim, f.retiredGit, f.retiredCap, f.fresh, f.active, f.job, f.ghost, f.activeCap, f.askpass);
});

/** Go workItemReads: the list reads and the per-id reads the hub saw. */
function workItemReads(seen: Seen[]): { lists: number; ids: string[] } {
  let lists = 0;
  const ids: string[] = [];
  for (const s of seen) {
    if (s.path.startsWith('/aihub/api/v1/work-items?')) lists++;
    else if (s.path.startsWith('/aihub/api/v1/work-items/')) ids.push(s.path.slice('/aihub/api/v1/work-items/'.length));
  }
  return { lists, ids: ids.sort() };
}

test('TestDoctorGitDirsAihubReadsAreBounded', T, async () => {
  const f = await fixture(true);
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
      const f = await fixture(true);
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
  const f = await fixture(true);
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
  const f = await fixture(true);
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
  const f = await fixture(true);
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

/** Go liveCapsule: a live capsule of wi (full: every top-level entry a capsule carries). */
function liveCapsule(f: Fixture, name: string, wi: string, full: boolean): string {
  const dir = join(dirname(f.retiredCap), name);
  touch(join(dir, 'artifacts', 'plan.md'));
  touch(join(dir, 'capsule.json'));
  writeFileSync(join(dir, 'capsule.json'), `{"work_item_id":"${wi}"}`);
  if (full) for (const p of ['.git', '.gitignore', 'repos/demo/README.md', 'runtime-state/execution.json', 'logs/step.log', 'session/transcript.jsonl', 'workflows/chore/workflow.yaml', 'sync/state.json']) touch(join(dir, p));
  age(dir);
  return dir;
}

test('TestDoctorCapsuleRetentionSlimsWrappedLiveCapsule', T, async () => {
  const f = await fixture(true);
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
  const f = await fixture(true);
  const dir = liveCapsule(f, 'demo-3', 'wi_done', true);
  execFileSync('git', ['init', '-q'], { cwd: join(dir, 'repos', 'demo'), env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: t.dir() }, stdio: 'ignore' });
  age(dir);
  const { status, detail } = await retention(f, '--prune-capsules');
  assert.equal(status, 'pass', detail);
  assert.ok(detail.includes(dir + ' (demo: uncommitted changes)'), detail);
  for (const p of ['.git', 'repos/demo/README.md', 'runtime-state', 'logs']) exists(true, join(dir, p));
});

test('TestDoctorCapsuleRetentionSlimsNothingWhileDaemonDown', T, async () => {
  const f = await fixture(false);
  const dir = liveCapsule(f, 'demo-3', 'wi_done', true);
  const { status, detail } = await retention(f, '--prune-capsules');
  assert.notEqual(status, 'fail');
  assert.ok(detail.includes('aihub unreachable') && detail.includes('reclaimable 0'), detail);
  for (const p of ['.git', 'repos', 'runtime-state', 'logs', 'session', 'workflows', 'sync']) exists(true, join(dir, p));
});
