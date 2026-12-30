import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { workspaceRepoUnits, type RepoUnit } from '../../src/verbs/doctor/repos.ts';
import { doctorJSON, fakeStation, machine, statusDoc, Temps, type DoctorDoc, type HubHandler } from './helpers.ts';
import { git, reposClone, reposDirty } from './gitfix.ts';

const t = new Temps();
afterEach(() => t.cleanup());
const T = { timeout: 60_000 };
const env = process.env;

function unit(units: RepoUnit[], suffix: string): RepoUnit {
  const u = units.find((x) => x.dir.endsWith(suffix));
  assert.ok(u, `no unit with dir suffix ${suffix} in ${JSON.stringify(units)}`);
  return u;
}

test('TestRepoUnitsFactsOnBranch', T, async () => {
  const ws = t.dir();
  const dir = reposClone(t, ws, 'one', 'release/v0.0.27');
  let units = await workspaceRepoUnits(env, ws);
  assert.equal(units.length, 1);
  let u = unit(units, '.repo/one');
  assert.deepEqual(u, { dir, cloneName: 'one', branch: 'release/v0.0.27', dirty: false, unpushed: false, checked: '' });
  reposDirty(dir);
  u = (await workspaceRepoUnits(env, ws))[0]!;
  assert.ok(u.dirty && !u.unpushed, JSON.stringify(u));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'local only');
  units = await workspaceRepoUnits(env, ws);
  u = units[0]!;
  assert.ok(!u.dirty && u.unpushed, JSON.stringify(u));
});

test('TestRepoUnitsEnumeratesClonesOnly', T, async () => {
  const ws = t.dir();
  reposClone(t, ws, 'a', 'main');
  reposClone(t, ws, 'b', 'main');
  mkdirSync(join(ws, '.repo', 'not-a-repo'), { recursive: true });
  writeFileSync(join(ws, '.repo', 'not-a-repo', 'notes.txt'), 'plain\n');
  const units = await workspaceRepoUnits(env, ws);
  assert.equal(units.length, 2, JSON.stringify(units));
  for (const u of units) assert.ok(u.dir.startsWith(join(ws, '.repo')) && u.checked === '', JSON.stringify(u));
});

test('TestRepoUnitsLinkedWorktreesReachedAndDeduped', T, async () => {
  const ws = t.dir();
  const parent = reposClone(t, ws, 'parent', 'main');
  const nested = join(ws, '.repo', 'wrap', 'cl-wtree');
  git(parent, 'worktree', 'add', '-q', '-b', 'feature/wt', nested);
  writeFileSync(join(nested, 'scratch-edit.txt'), 'untracked hand work\n');
  const units = await workspaceRepoUnits(env, ws);
  assert.equal(units.length, 2, JSON.stringify(units));
  const wu = unit(units, 'wrap/cl-wtree');
  assert.ok(wu.branch === 'feature/wt' && wu.dirty && !wu.unpushed && wu.cloneName === 'parent', JSON.stringify(wu));
  const pu = unit(units, '.repo/parent');
  assert.ok(!pu.dirty && pu.branch === 'main' && pu.cloneName === 'parent', JSON.stringify(pu));

  const ws2 = t.dir();
  const parent2 = reposClone(t, ws2, 'parent', 'main');
  const direct = join(ws2, '.repo', 'wt-direct');
  git(parent2, 'worktree', 'add', '-q', '-b', 'feature/direct', direct);
  const units2 = await workspaceRepoUnits(env, ws2);
  assert.equal(units2.length, 2, JSON.stringify(units2));
  const du = unit(units2, '.repo/wt-direct');
  assert.ok(du.branch === 'feature/direct' && du.cloneName === 'wt-direct' && du.checked === '', JSON.stringify(du));
});

test('TestRepoUnitsDetachedHead', T, async () => {
  const ws = t.dir();
  reposClone(t, ws, 'det', 'main');
  git(join(ws, '.repo', 'det'), 'checkout', '-q', '--detach');
  let u = unit(await workspaceRepoUnits(env, ws), '.repo/det');
  assert.ok(u.branch === '' && u.checked === '', JSON.stringify(u));
  reposDirty(join(ws, '.repo', 'det'));
  u = (await workspaceRepoUnits(env, ws))[0]!;
  assert.ok(u.branch === '' && u.dirty, JSON.stringify(u));
});

test('TestRepoUnitsNoRemotesAndUnbornHead', T, async () => {
  const ws = t.dir();
  const dir = join(ws, '.repo', 'local');
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'work.txt'), 'hand work\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'hand work, never pushed');
  let u = unit(await workspaceRepoUnits(env, ws), '.repo/local');
  assert.ok(u.unpushed && !u.dirty && u.branch === 'main' && u.checked === '', JSON.stringify(u));
  const unborn = join(ws, '.repo', 'fresh');
  mkdirSync(unborn, { recursive: true });
  git(unborn, 'init', '-q', '-b', 'main');
  writeFileSync(join(unborn, 'draft.txt'), 'draft\n');
  u = unit(await workspaceRepoUnits(env, ws), '.repo/fresh');
  assert.ok(u.branch === 'main' && u.dirty && !u.unpushed && u.checked === '', JSON.stringify(u));
});

test('TestRepoUnitsUnscannableCarriesReason', T, async () => {
  const ws = t.dir();
  reposClone(t, ws, 'good', 'main');
  mkdirSync(join(ws, '.repo', 'bad', '.git'), { recursive: true });
  const units = await workspaceRepoUnits(env, ws);
  const bu = unit(units, '.repo/bad');
  assert.notEqual(bu.checked, '', '.git dir only: the probe must not fake clean');
  assert.match(bu.checked, /^git \[(status --porcelain|worktree list --porcelain)\]: /);
  const gu = unit(units, '.repo/good');
  assert.ok(gu.checked === '' && !gu.dirty && !gu.unpushed, JSON.stringify(gu));
});

test('TestRepoUnitsGoneWorktreeCarriesReason', T, async () => {
  const ws = t.dir();
  const wt = join(t.dir(), 'wt');
  const clone = reposClone(t, ws, 'lost', 'main');
  git(clone, 'worktree', 'add', '-q', '-b', 'feature/x', wt);
  rmSync(wt, { recursive: true, force: true });
  const units = await workspaceRepoUnits(env, ws);
  assert.equal(units.length, 2, JSON.stringify(units));
  const cu = unit(units, '.repo/lost');
  assert.ok(!(cu.checked !== '' && cu.dir === clone), 'the clone unit must stay scannable');
  const wu = unit(units, basename(wt));
  assert.notEqual(wu.checked, '', 'gone worktree: the probe must carry a reason');
});

function reposHub(opts: { known?: Record<string, string[]>; items?: Record<string, string>; projFail?: Set<string>; slugged?: Set<string>; unreachable?: boolean } = {}): HubHandler {
  const known = opts.known ?? { e2e: ['pi-web'] };
  const items = opts.items ?? {};
  return ({ path }) => {
    if (opts.unreachable) {
      return { status: 503, body: `{"code":"DAEMON-503","detail":"Cell \\"default\\": its AIHub is unreachable: dial tcp 127.0.0.1:59997: connect: connection refused"}` };
    }
    let m = /^\/api\/v1\/work-items\/(.+)$/.exec(path);
    if (m) {
      const slug = decodeURIComponent(m[1]!);
      if (opts.slugged?.has(slug)) return { body: '', hijack: true };
      const st = items[slug];
      if (st !== undefined) return { body: `{"id":"wi_x","slug":"${slug}","project":"e2e","status":"${st}"}` };
      return { status: 404, body: '{"code":"CORE-404","detail":"no such work item"}' };
    }
    m = /^\/api\/v1\/projects\/([^/]+)\/ready-queue$/.exec(path);
    if (m) {
      const p = decodeURIComponent(m[1]!);
      if (!(p in known)) return { status: 404, body: '{"code":"CORE-404","detail":"no such project"}' };
      return { body: `{"project":"${p}","items":[],"running":[],"paused":[]}` };
    }
    m = /^\/api\/v1\/projects\/([^/]+)$/.exec(path);
    if (m) {
      const p = decodeURIComponent(m[1]!);
      if (opts.projFail?.has(p)) return { body: '', hijack: true };
      const repos = known[p];
      if (repos === undefined) return { status: 404, body: '{"code":"CORE-404","detail":"no such project"}' };
      return { body: `{"id":"prj_1","name":"${p}","repos":[${repos.map((r) => `{"name":"${r}","url":"file:///n/${r}.git"}`).join(',')}]}` };
    }
    return { status: 404, body: '{"code":"CORE-404","detail":"?"}' };
  };
}

async function reposDoctor(hub: HubHandler, ws: string, live = false): Promise<{ code: number; doc: DoctorDoc }> {
  const st = await fakeStation(t, { hub, status: live ? () => statusDoc('m-w') : undefined });
  const m = machine(t, st.socket, []);
  writeFileSync(m.cfgPath, `[host]\nsocket = "${st.socket}"\n[hub.default]\nserver = "http://hub.invalid"\napi_key = "k"\n[workspace."${ws}"]\nname = "e2e"\nproject.e2e = { hub = "default" }\n`, { mode: 0o600 });
  const r = await doctorJSON(m.env);
  return { code: r.code, doc: r.doc };
}

function reposRow(doc: DoctorDoc, want: string): string {
  const c = doc.checks.find((x) => x.name === 'workspace repo clones');
  assert.ok(c, `no repo clones row in ${JSON.stringify(doc.checks.map((x) => x.name))}`);
  assert.equal(c.status, want, c.detail);
  return c.detail;
}

test('TestRepoClonesDirtyReleaseWarns', T, async () => {
  const ws = t.dir();
  reposDirty(reposClone(t, ws, 'pi-web', 'release/v0.0.27'));
  const { doc } = await reposDoctor(reposHub(), ws);
  const detail = reposRow(doc, 'warn');
  for (const tok of ['pf file create', 'polyforge/', 'discard', '--project e2e --repo pi-web']) assert.ok(detail.includes(tok), `remediation token ${tok}: ${detail}`);
  assert.equal(
    detail,
    `1 .repo clone unit(s) with uncovered change(s): ${join(ws, '.repo', 'pi-web')}: branch release/v0.0.27 with uncommitted change(s) (modified, staged or untracked); file a WI first (\`pf file create --project e2e --repo pi-web\`, then carry the dirty work on its \`polyforge/<project>-<seq>\` delivery branch, or discard it — nothing is moved or committed; the remediation is each unit's`,
  );
});

test('TestRepoClonesUnpushedLocalCommitWarns', T, async () => {
  const ws = t.dir();
  const dir = reposClone(t, ws, 'cl-unpushed', 'feature/w198');
  reposDirty(dir);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'local only');
  const detail = reposRow((await reposDoctor(reposHub(), ws)).doc, 'warn');
  assert.ok(detail.includes('cl-unpushed') && detail.includes('remote-tracking ref'), detail);
});

test('TestRepoClonesCoveredInFlightSilent', T, async () => {
  const ws = t.dir();
  reposDirty(reposClone(t, ws, 'cl-covered', 'polyforge/e2e-9'));
  reposDirty(reposClone(t, ws, 'cl-anchor', 'release/v0.0.27'));
  const detail = reposRow((await reposDoctor(reposHub({ items: { 'e2e#9': 'ready' } }), ws)).doc, 'warn');
  assert.ok(!detail.includes('cl-covered'), detail);
  assert.ok(detail.includes('cl-anchor'), detail);
});

test('TestRepoClonesTerminalAndDetachedWarn', T, async () => {
  const ws = t.dir();
  reposDirty(reposClone(t, ws, 'cl-canceled', 'polyforge/e2e-9'));
  const det = reposClone(t, ws, 'cl-detached', 'main');
  git(det, 'checkout', '-q', '--detach');
  reposDirty(det);
  const detail = reposRow((await reposDoctor(reposHub({ items: { 'e2e#9': 'canceled' } }), ws)).doc, 'warn');
  assert.ok(detail.includes('cl-canceled') && detail.includes('canceled'), detail);
  assert.ok(detail.includes('cl-detached'), detail);
  assert.ok(detail.includes('(status canceled — a terminal state never covers)'), detail);
  assert.ok(detail.includes('branch a detached HEAD with'), detail);
});

test('TestRepoClonesUnregisteredWarns', T, async () => {
  const ws = t.dir();
  reposDirty(reposClone(t, ws, 'cl-stray', 'main'));
  const detail = reposRow((await reposDoctor(reposHub(), ws)).doc, 'warn');
  assert.ok(detail.includes('cl-stray') && detail.includes('not registered in any project of this workspace'), detail);
  assert.ok(!detail.includes('--project e2e --repo cl-stray'), detail);
});

test('TestRepoClonesCleanAndPlainSilent', T, async () => {
  const ws = t.dir();
  reposClone(t, ws, 'cl-clean', 'release/v0.0.27');
  mkdirSync(join(ws, '.repo', 'cl-plain'), { recursive: true });
  reposDirty(reposClone(t, ws, 'cl-anchor', 'main'));
  const detail = reposRow((await reposDoctor(reposHub(), ws)).doc, 'warn');
  assert.ok(!detail.includes('cl-clean') && !detail.includes('cl-plain'), detail);
  assert.ok(detail.includes('cl-anchor'), detail);
});

test('TestRepoClonesLinkedWorktreeScanned', T, async () => {
  const ws = t.dir();
  const parent = reposClone(t, ws, 'cl-parent', 'main');
  const nested = join(ws, '.repo', 'cl-wrap', 'cl-wtree');
  git(parent, 'worktree', 'add', '-q', '-b', 'feature/wt', nested);
  writeFileSync(join(nested, 'scratch-edit.txt'), 'untracked hand work\n');
  const detail = reposRow((await reposDoctor(reposHub(), ws)).doc, 'warn');
  assert.ok(detail.includes('cl-wtree') && detail.includes('cl-parent is not registered'), detail);
});

test('TestRepoClonesWarnOnlyNotInHarness', T, async () => {
  const ws = t.dir();
  reposDirty(reposClone(t, ws, 'cl-exit', 'release/v0.0.27'));
  const { code, doc } = await reposDoctor(reposHub(), ws, true);
  const fails = doc.checks.filter((c) => c.status === 'fail');
  for (const f of fails) assert.equal(f.name, 'null device', `unexpected fail ${f.name}: ${f.detail}`);
  if (fails.length === 0) {
    assert.equal(code, 0);
    assert.equal(doc.ok, true);
  }
  assert.ok(reposRow(doc, 'warn').includes('cl-exit'));
});

test('TestRepoClonesUnreachableSplit', T, async () => {
  const wsA = t.dir();
  reposDirty(reposClone(t, wsA, 'cl-delivery', 'polyforge/e2e-7'));
  let detail = reposRow((await reposDoctor(reposHub({ unreachable: true }), wsA)).doc, 'skip');
  assert.ok(detail.includes('cl-delivery'), detail);
  const wsB = t.dir();
  reposDirty(reposClone(t, wsB, 'cl-local', 'release/v0.0.27'));
  detail = reposRow((await reposDoctor(reposHub({ unreachable: true }), wsB)).doc, 'warn');
  assert.ok(detail.includes('cl-local'), detail);
  assert.ok(!detail.includes('not registered in any project of this workspace'), detail);
  assert.ok(detail.includes('the assignment face is incomplete: DAEMON-503: '), detail);
});

test('TestRepoClonesPassNoUnits', T, async () => {
  const ws = t.dir();
  const detail = reposRow((await reposDoctor(reposHub(), ws)).doc, 'pass');
  assert.equal(detail, '0 .repo clone unit(s) scanned, all clean or covered (no uncovered change)');
});

test('TestRepoClonesDelivery404Warns', T, async () => {
  const ws = t.dir();
  reposDirty(reposClone(t, ws, 'cl-404', 'polyforge/e2e-9'));
  const detail = reposRow((await reposDoctor(reposHub(), ws)).doc, 'warn');
  assert.ok(detail.includes('cl-404') && detail.includes('404'), detail);
});

test('TestRepoClonesWiReadFailSkip', T, async () => {
  const ws = t.dir();
  reposDirty(reposClone(t, ws, 'cl-dial', 'polyforge/e2e-9'));
  const detail = reposRow((await reposDoctor(reposHub({ items: { 'e2e#9': 'ready' }, slugged: new Set(['e2e#9']) }), ws)).doc, 'skip');
  assert.ok(detail.includes('cl-dial'), detail);
});

test('a delivery branch is asked of the AIHub its project is bound to in that workspace', T, async () => {
  const ws = t.dir(), asked: string[] = [];
  reposDirty(reposClone(t, ws, 'app', 'polyforge/web-3'));
  const st = await fakeStation(t, { hub: ({ path, profile }) => {
    if (!path.startsWith('/api/v1/work-items/')) return { body: '{"items":[]}' };
    asked.push(`${profile} ${decodeURIComponent(path)}`);
    return profile === 'gmi' ? { body: '{"id":"wi_x","slug":"web#3","project":"web","status":"running"}' } : { status: 404, body: '{"code":"CORE-404","detail":"no such work item"}' };
  } });
  const m = machine(t, st.socket, []);
  writeFileSync(m.cfgPath, `[host]\nsocket = "${st.socket}"\n[hub.default]\nserver = "http://d.invalid"\napi_key = "k"\n[hub.gmi]\nserver = "http://g.invalid"\napi_key = "k"\n[workspace."${ws}"]\nname = "w"\nproject.api = { hub = "default" }\nproject.web = { hub = "gmi" }\n`, { mode: 0o600 });
  reposRow((await doctorJSON(m.env)).doc, 'pass');
  assert.deepEqual(asked, ['gmi /api/v1/work-items/web#3']);
});

test('a clone is named after the projects of its own workspace only', T, async () => {
  const ws = t.dir(), beside = t.dir();
  for (const name of ['app', 'far']) reposDirty(reposClone(t, ws, name, 'main'));
  const st = await fakeStation(t, { hub: ({ path, profile }) => {
    const project = /^\/api\/v1\/projects\/([^/]+)$/.exec(path)?.[1];
    const repos = { web: profile === 'gmi' ? ['app'] : [], api: [], other: ['app', 'far'] }[project ?? ''];
    return { body: repos ? JSON.stringify({ name: project, repos: repos.map(name => ({ name })) }) : '{"items":[]}' };
  } });
  const m = machine(t, st.socket, []);
  writeFileSync(m.cfgPath, `[host]\nsocket = "${st.socket}"\n[hub.default]\nserver = "http://d.invalid"\napi_key = "k"\n[hub.gmi]\nserver = "http://g.invalid"\napi_key = "k"\n[workspace."${ws}"]\nname = "w"\nproject.api = { hub = "default" }\nproject.web = { hub = "gmi" }\n[workspace."${beside}"]\nname = "b"\nproject.other = { hub = "default" }\n`, { mode: 0o600 });
  const detail = reposRow((await doctorJSON(m.env)).doc, 'warn');
  assert.ok(detail.includes('--project web --repo app') && detail.includes('far is not registered in any project of this workspace'), detail);
  assert.ok(!detail.includes('other'), detail);
});
