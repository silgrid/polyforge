// registry.test.ts — `pf workflows` publish, clone, install, uninstall, delete, the listing's --public/--project and
// `show <name>@v<N>` against a fake station and an in-memory AIHub registry (polyforge#286 dev.31 REG-CLI; design
// inv/dev31/workflow-design.md §5.2, §5.3; the wire contract internal/common/api/workflows.go). pf runs as a child
// process over temp directories only (registry-fake.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeWorkflowArchive, encodeWorkflowArchive } from '@polyforge/pf-core/aihub';
import { contentHash } from '@polyforge/pf-core/workflow';
import { summarizeLane } from '@polyforge/harness/access';
import { FakeRegistry, laneFiles, pf, sent, startBench, writeLane, type Bench } from './registry-fake.ts';

const T = { timeout: 60_000 };

/** The archive of path → text (as a publish encodes it). */
function archiveOf(files: Record<string, string>): Buffer {
  return encodeWorkflowArchive(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text, 'utf8') })));
}

/** A bench with one built-in lane (basic) in its lanes root. */
async function bench(reg = new FakeRegistry()): Promise<Bench> {
  const b = await startBench(reg);
  writeLane(b.root, 'basic', laneFiles('basic'));
  return b;
}

async function withBench(fn: (b: Bench) => Promise<void>, reg?: FakeRegistry): Promise<void> {
  const b = await bench(reg);
  try {
    await fn(b);
  } finally {
    await b.close();
  }
}

const posts = (b: Bench) => b.hub.filter((r) => r.method !== 'GET');

// ---- publish ------------------------------------------------------------------------

test('publish: a lane that does not load, or that check finds an error in, is refused with nothing sent', T, () => withBench(async (b) => {
  const broken = writeLane(join(b.dir, 'src'), 'broken', { ...laneFiles('broken'), 'workflow.yaml': 'contract: 1\nname: broken\nsteps: nope\n' });
  let r = await pf(b, ['workflows', 'publish', broken, '--global']);
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stdout, /blocked: the lane does not load: WFC-/);
  assert.match(r.stdout, /\n  error   WFC-[0-9]+ .*workflow\.yaml/, 'each contract error is printed');
  assert.match(r.stderr, /^pf: workflows publish: refused — 1 reason\(s\) above\n$/);
  const unbudgeted = writeLane(join(b.dir, 'src'), 'nobudget', { ...laneFiles('nobudget'), 'workflow.yaml': 'contract: 1\nname: nobudget\ndescription: d\nsteps:\n  - id: work\n' });
  r = await pf(b, ['workflows', 'publish', unbudgeted, '--global']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /blocked: the authoring check finds 1 error\(s\): WFL-191 /);
  assert.deepEqual(posts(b), [], 'no publish reached AIHub');
}));

test('publish: a built-in lane name of this host is refused before the wire write', T, () => withBench(async (b) => {
  const dir = writeLane(join(b.dir, 'src'), 'basic', laneFiles('basic'));
  const r = await pf(b, ['workflows', 'publish', dir, '--global']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /blocked: basic is the name of a built-in lane this host ships/);
  assert.deepEqual(posts(b), []);
}));

test('publish: a new workflow — base 0, the archive whose sha256 is the lane\'s content hash, the access summary, built_against', T, () => withBench(async (b) => {
  const files = laneFiles('alpha', { 'scripts/run.py': 'print("hi")\n' });
  files['steps/work.md'] += '\nRun scripts/run.py.\n';
  const dir = writeLane(join(b.dir, 'src'), 'alpha', files);
  const r = await pf(b, ['workflows', 'publish', dir, '--global']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.deepEqual(sent(b), ['GET /api/v1/workflows/alpha', 'POST /api/v1/workflows/alpha/versions']);
  const body = JSON.parse(b.hub[1]!.body) as { base: number; contract: number; built_against: string; content_hash: string; policy_summary: unknown; archive: string; derived_from?: string };
  const archive = Buffer.from(body.archive, 'base64');
  assert.equal(body.base, 0);
  assert.equal(body.contract, 1);
  assert.equal(body.built_against, 'v0.3.0-test');
  assert.equal(body.content_hash, 'sha256:' + createHash('sha256').update(archive).digest('hex'));
  assert.equal(body.content_hash, contentHash(dir, Object.keys(files)), 'the archive hash is the lane directory\'s content hash');
  assert.deepEqual(decodeWorkflowArchive(archive).map((f) => f.path), Object.keys(files).sort());
  assert.deepEqual(body.policy_summary, summarizeLane([{ id: 'work' }]), 'the summary of the authorization model\'s one summarizer');
  assert.equal(body.derived_from, undefined);
  assert.match(r.stdout, /^publish alpha@v1 \(a new public workflow\) from /);
  assert.match(r.stdout, /\n  scope: global — every key sees it\n/);
  assert.equal(JSON.parse(b.hub[1]!.body).scope, 'global');
  assert.match(r.stdout, /review list:\n  script scripts\/run.py sha256 [0-9a-f]{64} \(work definition\)\n/);
  assert.match(r.stdout, /access: no step loosens the default\n/);
  assert.match(r.stdout, /\n--- \/dev\/null\n\+\+\+ b\/workflow.yaml\n@@ -0,0 \+1,6 @@\n\+contract: 1\n/);
  assert.match(r.stdout, /published alpha@v1 \(sha256:[0-9a-f]{64}\)\n$/);
}));

test('publish: a new version needs --base vN (the optimistic lock); the review is the whole diff against the newest version; a stale base is refused', T, () => withBench(async (b) => {
  const v1 = laneFiles('alpha');
  b.reg.seed('alpha', archiveOf(v1));
  const dir = writeLane(join(b.dir, 'src'), 'alpha', { ...v1, 'README.md': '# alpha\n\nA custom lane, now documented.\n' });
  let r = await pf(b, ['workflows', 'publish', dir, '--global']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /blocked: alpha is already published \(newest v1\): a new version names the version it was reviewed against, --base v1/);
  assert.match(r.stdout, /diff against v1: 1 file\(s\)\n--- a\/README.md\n\+\+\+ b\/README.md\n@@ -1,3 \+1,3 @@\n # alpha\n \n-A custom lane.\n\+A custom lane, now documented.\n/);
  r = await pf(b, ['workflows', 'publish', dir, '--base', 'v1', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^publish alpha@v2 over v1 from /);
  assert.match(r.stdout, /dry run: nothing published\n$/);
  assert.deepEqual(posts(b), []);
  r = await pf(b, ['workflows', 'publish', dir, '--base', 'v1']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(posts(b)[0]!.body).base, 1);
  assert.match(r.stdout, /published alpha@v2 /);
  // v2 is the newest now: --base v1 is stale, refused before anything is sent
  writeFileSync(join(dir, 'README.md'), '# alpha\n\nThird.\n');
  r = await pf(b, ['workflows', 'publish', dir, '--base', 'v1']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /blocked: --base v1 is not the newest version of alpha \(v2\)/);
  assert.equal(posts(b).length, 1);
  // the same content as a version: nothing to publish
  writeFileSync(join(dir, 'README.md'), v1['README.md']!);
  r = await pf(b, ['workflows', 'publish', dir, '--base', 'v2']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /blocked: the content equals alpha@v1: nothing to publish/);
}));

test('publish: AIHub\'s refusals keep their code and reason with the next move (a stale base raced, another publisher)', T, () => withBench(async (b) => {
  b.reg.seed('alpha', archiveOf(laneFiles('alpha')));
  const dir = writeLane(join(b.dir, 'src'), 'alpha', { ...laneFiles('alpha'), 'README.md': '# alpha\n\nnew\n' });
  b.reg.forced.push({ method: 'POST', prefix: '/api/v1/workflows/alpha/versions', status: 409, body: '{"code":"CORE-409","detail":"base 1 is not the newest version 2","extra":{"reason":"WORKFLOW_BASE_STALE"}}' });
  let r = await pf(b, ['workflows', 'publish', dir, '--base', 'v1']);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'pf: CORE-409: base 1 is not the newest version 2 — another version landed since the review: run the publish again to review the new diff\n');
  b.reg.forced.push({ method: 'POST', prefix: '/api/v1/workflows/alpha/versions', status: 403, body: '{"code":"AUTH-403","detail":"only the publisher adds a version"}' });
  r = await pf(b, ['--json', 'workflows', 'publish', dir, '--base', 'v1']);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, '{"code":"AUTH-403","detail":"only the publisher adds a version — only its original publisher adds a version, with an unscoped key of a human user; another publisher\'s workflow is changed by cloning it"}\n');
}));

test('publish: --derived-from is shape-checked and recorded with a new workflow only; --json prints the plan and the answer', T, () => withBench(async (b) => {
  const dir = writeLane(join(b.dir, 'src'), 'gamma', laneFiles('gamma'));
  let r = await pf(b, ['workflows', 'publish', dir, '--global', '--derived-from', 'somewhere']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /blocked: "somewhere" is no derivation record/);
  r = await pf(b, ['--json', 'workflows', 'publish', dir, '--global', '--derived-from', 'beta@v3']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(posts(b)[0]!.body).derived_from, 'beta@v3');
  const doc = JSON.parse(r.stdout) as { plan: { name: string; base: number; version: number; derived_from: string; blockers: string[]; diff: { path: string; status: string }[]; check: { ok: boolean } }; published: { version: number } };
  assert.equal(doc.plan.name, 'gamma');
  assert.equal(doc.plan.version, 1);
  assert.equal(doc.plan.derived_from, 'beta@v3');
  assert.deepEqual(doc.plan.blockers, []);
  assert.equal(doc.plan.check.ok, true);
  assert.deepEqual(doc.plan.diff.map((d) => d.status), ['added', 'added', 'added']);
  assert.equal(doc.published.version, 1);
}));

test('publish: a symlink in the lane is refused (an archive cannot carry one)', T, () => withBench(async (b) => {
  const dir = writeLane(join(b.dir, 'src'), 'delta', laneFiles('delta'));
  symlinkSync('/etc/hostname', join(dir, 'steps', 'link.md'));
  const r = await pf(b, ['workflows', 'publish', dir, '--global']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /WFL-193/);
  assert.deepEqual(posts(b), []);
}));

// ---- clone ----------------------------------------------------------------------------

test('clone: a built-in lane becomes a new workflow under --out, renamed, with its derivation record; AIHub is only read', T, () => withBench(async (b) => {
  const out = join(b.dir, 'ws', '.polyforge', 'workflows');
  const r = await pf(b, ['workflows', 'clone', 'basic', '--as', 'mybasic', '--out', out]);
  assert.equal(r.code, 0, r.stderr);
  const dir = join(out, 'mybasic');
  assert.match(readFileSync(join(dir, 'workflow.yaml'), 'utf8'), /^name: mybasic$/m);
  assert.deepEqual(readdirSync(out), ['mybasic'], 'the staging directory is gone');
  const hash = contentHash(join(b.root, 'basic'), Object.keys(laneFiles('basic')));
  const record = `builtin:basic@v0.3.0-test#${hash}`;
  assert.equal(r.stdout, `cloned the built-in lane basic as mybasic into ${dir} (3 file(s)); nothing is published yet\nnext, after editing: pf workflows publish ${dir} --derived-from ${record} with its scope, --project <p> or --global\n`);
  assert.deepEqual(sent(b), ['GET /api/v1/workflows/mybasic'], 'clone writes nothing to AIHub');
  // the printed publish carries the record
  const p = await pf(b, ['workflows', 'publish', dir, '--derived-from', record, '--global']);
  assert.equal(p.code, 0, p.stderr + p.stdout);
  assert.equal(JSON.parse(posts(b)[0]!.body).derived_from, record);
}));

test('clone: a public version (a deleted workflow\'s too), its record <name>@v<N>; the newest when none is named', T, () => withBench(async (b) => {
  b.reg.seed('alpha', archiveOf(laneFiles('alpha')));
  b.reg.seed('alpha', archiveOf({ ...laneFiles('alpha'), 'README.md': '# alpha v2\n' }));
  b.reg.workflows.get('alpha')!.status = 'deleted';
  const out = join(b.dir, 'out');
  let r = await pf(b, ['--json', 'workflows', 'clone', 'alpha@v1', '--as', 'mine', '--out', out]);
  assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(r.stdout) as { name: string; derived_from: string; source: string; looser: unknown[]; publish: string };
  assert.equal(doc.derived_from, 'alpha@v1');
  assert.equal(doc.source, 'alpha@v1');
  assert.deepEqual(doc.looser, []);
  assert.equal(readFileSync(join(out, 'mine', 'README.md'), 'utf8'), '# alpha\n\nA custom lane.\n');
  r = await pf(b, ['workflows', 'clone', 'alpha', '--as', 'mine2', '--out', out]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /--derived-from alpha@v2 with its scope, --project <p> or --global\n$/);
  assert.equal(readFileSync(join(out, 'mine2', 'README.md'), 'utf8'), '# alpha v2\n');
}));

test('clone: refused before anything lands — a built-in or taken name, an existing target, a missing version, a corrupt archive', T, () => withBench(async (b) => {
  b.reg.seed('alpha', archiveOf(laneFiles('alpha')));
  const out = join(b.dir, 'out');
  let r = await pf(b, ['workflows', 'clone', 'alpha', '--as', 'basic', '--out', out]);
  assert.equal(r.stderr, 'pf: workflows clone: basic is the name of a built-in lane this host ships — choose another name\n');
  r = await pf(b, ['workflows', 'clone', 'basic', '--as', 'alpha', '--out', out]);
  assert.equal(r.stderr, 'pf: workflows clone: alpha is already a public workflow (active, newest v1) — a name is never reused; choose another\n');
  mkdirSync(join(out, 'taken'), { recursive: true });
  r = await pf(b, ['workflows', 'clone', 'basic', '--as', 'taken', '--out', out]);
  assert.equal(r.stderr, `pf: workflows clone: ${join(out, 'taken')} already exists\n`);
  r = await pf(b, ['workflows', 'clone', 'alpha@v9', '--as', 'fresh', '--out', out]);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'pf: CORE-404: workflow alpha has no version v9 (its newest is v1)\n');
  b.reg.workflows.get('alpha')!.versions[0]!.archive = archiveOf({ ...laneFiles('alpha'), 'README.md': 'tampered\n' });
  r = await pf(b, ['workflows', 'clone', 'alpha@v1', '--as', 'fresh', '--out', out]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^pf: the archive of alpha@v1 hashes to sha256:[0-9a-f]{64}, not its content hash sha256:/);
  r = await pf(b, ['workflows', 'clone', 'alpha']);
  assert.equal(r.stderr, 'pf: workflows clone: --as <new-name> and --out <dir> are required (the clone lands at <dir>/<new-name>/)\n');
  assert.deepEqual(readdirSync(out), ['taken'], 'nothing landed');
  assert.deepEqual(posts(b), []);
}));

// ---- install, uninstall, delete ---------------------------------------------------------

test('install: the newest version by default, named explicitly on the wire; an upgrade re-pins the unclaimed work items; --no-repin keeps them', T, () => withBench(async (b) => {
  b.reg.seed('alpha', archiveOf(laneFiles('alpha')));
  let r = await pf(b, ['workflows', 'install', 'alpha', '--project', 'proj']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'install alpha@v1 in project proj\n  scope: global\n  access: no step loosens the default\ninstalled alpha@v1 in project proj\nre-pinned 0 unclaimed work item(s)\n');
  const put = posts(b)[0]!;
  assert.equal(`${put.method} ${put.path}`, 'PUT /api/v1/projects/proj/workflows/alpha');
  assert.deepEqual(JSON.parse(put.body), { version: 1, repin_unclaimed: true });
  b.reg.seed('alpha', archiveOf({ ...laneFiles('alpha'), 'README.md': '# alpha\n\nv2\n' }));
  b.reg.items.push({ id: 'wi_a', project: 'proj', name: 'alpha', version: 1, claimed: false }, { id: 'wi_b', project: 'proj', name: 'alpha', version: 1, claimed: true });
  r = await pf(b, ['workflows', 'install', 'alpha@v2', '--project', 'proj']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'upgrade alpha in project proj: v1 → v2\n  scope: global\n  access: no step loosens the default\n  modified README.md +1 −1\ninstalled alpha@v2 in project proj\nre-pinned 1 unclaimed work item(s): wi_a\n');
  assert.deepEqual(b.reg.items.map((i) => [i.id, i.version]), [['wi_a', 2], ['wi_b', 1]], 'a claimed work item keeps its pin');
  r = await pf(b, ['workflows', 'install', 'alpha@v1', '--project', 'proj', '--no-repin']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(posts(b).at(-1)!.body), { version: 1 }, 'repin_unclaimed false is omitted on the wire');
  assert.match(r.stdout, /^move alpha in project proj: v2 → v1\n/);
  assert.match(r.stdout, /unclaimed work items keep their pin \(--no-repin\)\n$/);
}));

test('install: a deleted workflow is refused; --dry-run writes nothing; --json prints the plan and the result', T, () => withBench(async (b) => {
  b.reg.seed('alpha', archiveOf(laneFiles('alpha')));
  let r = await pf(b, ['--json', 'workflows', 'install', 'alpha', '--project', 'proj', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(r.stdout) as { plan: { version: number; from: unknown; repin_unclaimed: boolean; blockers: string[]; diff: unknown[] }; result: unknown };
  assert.equal(doc.plan.version, 1);
  assert.equal(doc.plan.from, null);
  assert.equal(doc.result, null);
  assert.equal(doc.plan.diff.length, 3);
  assert.deepEqual(posts(b), []);
  b.reg.workflows.get('alpha')!.status = 'deleted';
  r = await pf(b, ['workflows', 'install', 'alpha', '--project', 'proj']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /blocked: alpha was deleted by its publisher: it takes no new install or upgrade/);
  assert.deepEqual(posts(b), []);
}));

test('uninstall removes the project\'s install; delete needs --yes and tombstones the workflow', T, () => withBench(async (b) => {
  b.reg.seed('alpha', archiveOf(laneFiles('alpha')));
  b.reg.installs.set('proj/alpha', { project_id: 'prj_proj', name: 'alpha', version: 1, content_hash: b.reg.workflows.get('alpha')!.versions[0]!.content_hash, installed_by: 'u', installed_at: 't' });
  let r = await pf(b, ['workflows', 'uninstall', 'alpha', '--project', 'proj']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'uninstalled alpha@v1 from project proj; its pinned work items keep running it, and a new work item can no longer choose it\n');
  r = await pf(b, ['workflows', 'uninstall', 'alpha', '--project', 'proj']);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'pf: CORE-404: alpha is not installed in proj\n');
  r = await pf(b, ['workflows', 'delete', 'alpha']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^pf: workflows delete: deleting alpha takes it out of the catalog for good — .*; re-run with --yes\n$/);
  assert.deepEqual(sent(b), ['DELETE /api/v1/projects/proj/workflows/alpha', 'DELETE /api/v1/projects/proj/workflows/alpha']);
  r = await pf(b, ['workflows', 'delete', 'alpha', '--yes']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'deleted alpha (its 1 version(s) stay readable; pinned work items still run; the name is never reused)\n');
  assert.equal(b.reg.workflows.get('alpha')!.status, 'deleted');
}));

// ---- the listing and show ----------------------------------------------------------------

test('the listing: --public adds the catalog, --project the installs with their newest version; without them nothing is read from AIHub', T, () => withBench(async (b) => {
  b.reg.seed('alpha', archiveOf(laneFiles('alpha')));
  b.reg.seed('alpha', archiveOf({ ...laneFiles('alpha'), 'README.md': 'v2\n' }));
  b.reg.installs.set('proj/alpha', { project_id: 'prj_proj', name: 'alpha', version: 1, content_hash: b.reg.workflows.get('alpha')!.versions[0]!.content_hash, installed_by: 'u', installed_at: 't' });
  let r = await pf(b, ['workflows']);
  assert.equal(r.code, 0, r.stderr);
  let doc = JSON.parse(r.stdout) as { bundles: { name: string; source: string }[]; catalog?: { name: string; latest_version: number }[]; installed?: { project: string; installs: { name: string; version: number; latest_version: number; status: string }[] }; registry_reason?: string };
  assert.deepEqual(doc.bundles.map((x) => [x.name, x.source]), [['basic', 'builtin']]);
  assert.ok(!('catalog' in doc) && !('installed' in doc) && !('registry_reason' in doc));
  assert.deepEqual(b.hub, []);
  r = await pf(b, ['workflows', '--public', '--project', 'proj']);
  assert.equal(r.code, 0, r.stderr);
  doc = JSON.parse(r.stdout);
  assert.deepEqual(doc.catalog!.map((w) => [w.name, w.latest_version]), [['alpha', 2]]);
  assert.deepEqual(doc.installed, { project: 'proj', installs: [{ project_id: 'prj_proj', name: 'alpha', version: 1, content_hash: b.reg.workflows.get('alpha')!.versions[0]!.content_hash, installed_by: 'u', installed_at: 't', status: 'active', latest_version: 2, scope: 'global' }] });
}));

test('show <name>@v<N>: the public version as the loader reads it on this host, with its registry facts; paths lane-relative', T, () => withBench(async (b) => {
  b.reg.seed('alpha', archiveOf(laneFiles('alpha')), { derivedFrom: 'basic@v1' });
  const r = await pf(b, ['workflows', 'show', 'alpha@v1']);
  assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(r.stdout) as { name: string; dir: string; source: string; ok: boolean; steps: { id: string; definition: { file: string; from: string } }[]; files: { path: string }[]; public: { version: number; derived_from: string; status: string; scope: string } };
  assert.equal(doc.name, 'alpha');
  assert.equal(doc.dir, '');
  assert.equal(doc.source, 'public');
  assert.equal(doc.ok, true);
  assert.deepEqual(doc.steps.map((s) => [s.id, s.definition.file, s.definition.from]), [['work', 'steps/work.md', 'lane']]);
  assert.deepEqual(doc.files.map((f) => f.path), ['README.md', 'steps/work.md', 'workflow.yaml']);
  assert.equal(doc.public.version, 1);
  assert.equal(doc.public.scope, 'global');
  assert.equal(doc.public.derived_from, 'basic@v1');
  assert.deepEqual(readdirSync(join(b.dir, 'tmp')), [], 'the staged lane is removed');
  const bad = await pf(b, ['workflows', 'show', 'alpha@']);
  assert.equal(bad.stderr, 'pf: workflows show: "alpha@" names no version (write <name>@v<N>, N ≥ 1)\n');
}));

// ---- an AIHub without the registry --------------------------------------------------------

const oldText = "this AIHub's program predates public workflows (its administrator upgrades it); local lanes and drafts still work in this workspace";
const unmigratedText = 'this AIHub has not enabled public workflows yet (its database awaits the registry upgrade); local lanes and drafts still work in this workspace';

test('an AIHub without the registry (plain-text 404, fleet/live too): one clear refusal; the listing keeps it as its registry_reason', T, async () => {
  const reg = new FakeRegistry();
  reg.absent = true;
  reg.fleetLive = 404;
  await withBench(async (b) => {
    const dir = writeLane(join(b.dir, 'src'), 'alpha', laneFiles('alpha'));
    let r = await pf(b, ['workflows', 'publish', dir, '--global']);
    assert.equal(r.code, 1);
    assert.equal(r.stderr, `pf: HTTP-404: ${oldText}\n`);
    r = await pf(b, ['--json', 'workflows', 'install', 'alpha', '--project', 'proj']);
    assert.equal(r.code, 1);
    assert.equal(r.stderr, JSON.stringify({ code: 'HTTP-404', detail: oldText, extra: { reason: 'REGISTRY_ABSENT' } }) + '\n');
    r = await pf(b, ['workflows', 'clone', 'basic', '--as', 'x', '--out', join(b.dir, 'o')]);
    assert.equal(r.stderr, `pf: HTTP-404: ${oldText}\n`);
    r = await pf(b, ['workflows', '--public']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal((JSON.parse(r.stdout) as { registry_reason: string }).registry_reason, `HTTP-404: ${oldText}`);
  }, reg);
});

test('a current AIHub whose database lacks the registry (registry 404, fleet/live answers): "not enabled yet", never "too old"', T, async () => {
  const reg = new FakeRegistry();
  reg.absent = true;
  reg.fleetLive = 200;
  await withBench(async (b) => {
    let r = await pf(b, ['--json', 'workflows', 'install', 'alpha', '--project', 'proj']);
    assert.equal(r.code, 1);
    assert.equal(r.stderr, JSON.stringify({ code: 'HTTP-404', detail: unmigratedText, extra: { reason: 'REGISTRY_NOT_MIGRATED' } }) + '\n');
    r = await pf(b, ['workflows', '--public']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal((JSON.parse(r.stdout) as { registry_reason: string }).registry_reason, `HTTP-404: ${unmigratedText}`);
  }, reg);
});

// ---- a step or a task agent ---------------------------------------------------------------

test('a step or a task agent is refused every registry subcommand (DAEMON-403) before anything reaches the station', T, () => withBench(async (b) => {
  const dir = writeLane(join(b.dir, 'src'), 'alpha', laneFiles('alpha'));
  const step = { PF_WI_ID: 'wi_step', PF_DAEMON_ID: 'd1', PF_STEP_TOKEN: 'tok' };
  for (const argv of [['workflows', 'publish', dir, '--global'], ['workflows', 'widen', 'alpha', '--yes'], ['workflows', 'install', 'alpha', '--project', 'p'], ['workflows', 'delete', 'alpha', '--yes'], ['workflows', 'clone', 'basic', '--as', 'x', '--out', dir]]) {
    const r = await pf(b, argv, { env: step });
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.stderr, /^pf: DAEMON-403: pf workflows refused inside a workflow step: step agents hold no aihub access/);
    const t = await pf(b, argv, { env: { PF_TASK_ID: 'task_1', PF_DAEMON_ID: 'd1' } });
    assert.equal(t.code, 1);
    assert.match(t.stderr, /^pf: DAEMON-403: pf workflows .* refused inside a task agent/);
  }
  assert.deepEqual(b.hub, []);
}));

// ---- access looser than the default (OD-AM15) ----------------------------------------------

test('looser access: clone and install wait for the operator\'s confirmation', T, async () => {
  await withBench(async (b) => {
    const files = { ...laneFiles('open'), 'workflow.yaml': 'contract: 1\nname: open\ndescription: d\nsteps:\n  - id: work\n    budget: { wall_minutes: 30 }\n    access: { network: open }\n' };
    b.reg.seed('open', archiveOf(files));
    let r = await pf(b, ['workflows', 'install', 'open', '--project', 'proj']);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /blocked: open@v1 is looser than the default access — step work network open; confirm it \(--yes\)/);
    const record = join(b.dir, 'pfdata', 'lane-confirmations.json');
    assert.ok(!existsSync(record));
    r = await pf(b, ['workflows', 'install', 'open', '--project', 'proj', '--yes']);
    assert.equal(r.code, 0, r.stderr);
    // The confirmation is this host's (its data dir; REG-HOST's record): a claim of a work item pinned to open@v1 runs here.
    const hash = 'sha256:' + createHash('sha256').update(archiveOf(files)).digest('hex');
    const confirmed = () => (JSON.parse(readFileSync(record, 'utf8')) as { confirmed: { hash: string; name: string; version: number; keys: string[] }[] }).confirmed
      .map((c) => [c.hash, c.name, c.version, c.keys]);
    assert.deepEqual(confirmed(), [[hash, 'open', 1, ['work.network=open']]]);
    const out = join(b.dir, 'out');
    r = await pf(b, ['workflows', 'clone', 'open@v1', '--as', 'mine', '--out', out]);
    assert.equal(r.code, 1);
    assert.ok(!existsSync(join(out, 'mine')));
    r = await pf(b, ['workflows', 'clone', 'open@v1', '--as', 'mine', '--out', out, '--yes']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(confirmed(), [[hash, 'open', 1, ['work.network=open']]]);
  });
});

test('a version that loosens nothing records no confirmation on install or clone', T, () => withBench(async (b) => {
  b.reg.seed('plain', archiveOf(laneFiles('plain')));
  assert.equal((await pf(b, ['workflows', 'install', 'plain', '--project', 'proj'])).code, 0);
  assert.equal((await pf(b, ['workflows', 'clone', 'plain@v1', '--as', 'mine', '--out', join(b.dir, 'out')])).code, 0);
  assert.ok(!existsSync(join(b.dir, 'pfdata', 'lane-confirmations.json')));
}));

test('no station: the registry subcommands that judge a lane say so, naming the subcommand', T, () => withBench(async (b) => {
  const dir = writeLane(join(b.dir, 'src'), 'alpha', laneFiles('alpha'));
  const env = { PF_DAEMON_SOCKET: join(b.dir, 'nowhere', 'pf.sock') };
  const r = await pf(b, ['workflows', 'publish', dir, '--global'], { env });
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'pf: workflows publish: no lane set — the station does not answer or names no workflows dir; start the station (the workstation launcher runs it)\n');
  const c = await pf(b, ['workflows', 'install', 'alpha', '--project', 'p'], { env });
  assert.match(c.stderr, /^pf: workflows install: no lane set/);
}));

// ---- scope: global, or one project's (owner 12-05) ------------------------------------------

test('scope: a new workflow names --project <p> or --global, never neither nor both; a new version needs none', T, () => withBench(async (b) => {
  const dir = writeLane(join(b.dir, 'src'), 'alpha', laneFiles('alpha'));
  let r = await pf(b, ['workflows', 'publish', dir]);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'pf: workflows publish: a new workflow names its scope: --project <p> (only that project\'s readers see it, and it is installed there) or --global (every key sees it)\n');
  r = await pf(b, ['workflows', 'publish', dir, '--project', 'proj', '--global']);
  assert.equal(r.stderr, 'pf: workflows publish: --project and --global exclude each other (a workflow is global or one project\'s)\n');
  assert.deepEqual(b.hub, [], 'refused before anything is read');
  r = await pf(b, ['workflows', 'publish', dir, '--project', 'proj']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.deepEqual((({ scope, project }) => ({ scope, project }))(JSON.parse(posts(b)[0]!.body)), { scope: 'project', project: 'proj' });
  assert.match(r.stdout, /\n  scope: project proj — only that project's readers see it, and AIHub installs it there with v1\n/);
  assert.match(r.stdout, /published alpha@v1 \(sha256:[0-9a-f]{64}\)\ninstalled alpha@v1 in project proj\n$/);
  assert.equal(b.reg.installs.get('proj/alpha')?.version, 1, 'AIHub installed v1 with the publish');
  // a new version inherits the scope: no flag on the wire
  writeFileSync(join(dir, 'README.md'), '# alpha\n\nv2\n');
  r = await pf(b, ['workflows', 'publish', dir, '--base', 'v1']);
  assert.equal(r.code, 0, r.stderr);
  const body = JSON.parse(posts(b)[1]!.body) as Record<string, unknown>;
  assert.ok(!('scope' in body) && !('project' in body), JSON.stringify(body));
  assert.match(r.stdout, /\n  scope: project proj — only that project's readers see it\n/);
  // a different scope on a new version: AIHub's 400, as it came
  writeFileSync(join(dir, 'README.md'), '# alpha\n\nv3\n');
  r = await pf(b, ['workflows', 'publish', dir, '--base', 'v2', '--global']);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'pf: CORE-400: workflow alpha is project: a new version keeps its scope\n');
}));

test('widen: needs --yes, makes a project workflow global (its publisher only); a project workflow installs in its own project only', T, () => withBench(async (b) => {
  b.reg.seed('alpha', archiveOf(laneFiles('alpha')), { project: 'proj' });
  let r = await pf(b, ['workflows', 'install', 'alpha', '--project', 'other']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /blocked: alpha belongs to project proj: a project workflow installs in its own project only — its publisher may widen it to global \(pf workflows widen alpha\)/);
  assert.deepEqual(posts(b), []);
  r = await pf(b, ['workflows', 'install', 'alpha', '--project', 'proj']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /\n  scope: project proj\n/);
  r = await pf(b, ['workflows', 'widen', 'alpha']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^pf: workflows widen: widening alpha to global lets every key of the AIHub see it and any project install it, and a scope never narrows again; re-run with --yes\n$/);
  assert.equal(posts(b).length, 1);
  b.reg.forced.push({ method: 'POST', prefix: '/api/v1/workflows/alpha/widen', status: 403, body: '{"code":"AUTH-403","detail":"not the publisher"}' });
  r = await pf(b, ['workflows', 'widen', 'alpha', '--yes']);
  assert.equal(r.stderr, 'pf: AUTH-403: not the publisher — only its original publisher widens a workflow, with an unscoped key\n');
  r = await pf(b, ['--json', 'workflows', 'widen', 'alpha', '--yes']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal((JSON.parse(r.stdout) as { scope: string }).scope, 'global');
  assert.equal(sent(b).at(-1), 'POST /api/v1/workflows/alpha/widen');
  r = await pf(b, ['workflows', 'install', 'alpha', '--project', 'other']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /\n  scope: global\n/);
  // AIHub's own refusal (a race: the scope seen before the install) keeps its reason with the next move
  b.reg.seed('beta', archiveOf(laneFiles('beta')));
  b.reg.forced.push({ method: 'PUT', prefix: '/api/v1/projects/other/workflows/beta', status: 409, body: '{"code":"CORE-409","detail":"workflow beta belongs to project proj","extra":{"reason":"WORKFLOW_PROJECT_SCOPED"}}' });
  r = await pf(b, ['workflows', 'install', 'beta', '--project', 'other']);
  assert.equal(r.stderr, 'pf: CORE-409: workflow beta belongs to project proj — a project workflow installs in its own project only; its publisher may widen it to global (pf workflows widen beta)\n');
}));

test('scope in the listing and show: --public lists what the caller sees with each scope; --project rows carry their scope', T, () => withBench(async (b) => {
  b.reg.seed('alpha', archiveOf(laneFiles('alpha')));
  b.reg.seed('mine', archiveOf(laneFiles('mine')), { project: 'proj' });
  b.reg.seed('theirs', archiveOf(laneFiles('theirs')), { project: 'secret' });
  b.reg.readable = new Set(['proj']);
  b.reg.installs.set('proj/mine', { project_id: 'prj_proj', name: 'mine', version: 1, content_hash: b.reg.workflows.get('mine')!.versions[0]!.content_hash, installed_by: 'u', installed_at: 't' });
  let r = await pf(b, ['workflows', '--public', '--project', 'proj']);
  assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(r.stdout) as { catalog: { name: string; scope: string; project?: string; project_id?: string }[]; installed: { installs: { name: string; scope: string }[] } };
  assert.deepEqual(doc.catalog.map((w) => [w.name, w.scope, w.project ?? '', w.project_id ?? '']), [['alpha', 'global', '', ''], ['mine', 'project', 'proj', 'prj_proj']], 'a project workflow the caller cannot read is not listed');
  assert.deepEqual(doc.installed.installs.map((i) => [i.name, i.scope]), [['mine', 'project']]);
  r = await pf(b, ['workflows', 'show', 'mine@v1']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual((({ scope, project }) => ({ scope, project }))((JSON.parse(r.stdout) as { public: { scope: string; project: string } }).public), { scope: 'project', project: 'proj' });
  r = await pf(b, ['workflows', 'show', 'theirs@v1']);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'pf: CORE-404: workflow "theirs"\n', 'a project workflow the caller cannot read answers like an unknown name');
}));
