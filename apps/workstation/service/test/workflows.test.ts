// carries: apps/workstation/service/workflows.ts apps/workstation/service/pi-extensions/workflow-author/index.ts apps/workstation/service/test/station-fake.ts apps/workstation/service/test/registry-fake.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { presets } from '@polyforge/harness/access';
import { ContractVersion } from '@polyforge/pf-core/workflow';
import type { Adapter, RuntimeInput } from '../adapters/types.ts';
import type { Data } from '../http.ts';
import { authorBridge, authorTools, createWorkflows } from '../workflows.ts';
import { serveRoute, stubScope } from './data-routes.ts';
import { fakeRegistry } from './registry-fake.ts';
import { fakeStation, ok } from './station-fake.ts';

const origin = 'https://station.test';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const extension = fileURLToPath(new URL('../pi-extensions/workflow-author/index.ts', import.meta.url));

async function lane(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), text);
  }
}

const yaml = (name: string, extra = '') =>
  `contract: ${ContractVersion}\nname: ${name}\ndescription: ${name} lane\nsteps:\n  - id: work\n    budget: { wall_minutes: 30 }\n${extra}`;
/** A lane pf refuses to load: it targets a contract this pf does not implement (WFC-101 at line 1). */
const broken = (name: string) => yaml(name).replace(`contract: ${ContractVersion}`, `contract: ${ContractVersion + 1}`);
/** A step definition pf takes (its front matter names it and says what it does). */
const definition = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name} step\n---\n${body}\n`;
/** A test scenario pf runs: a work item whose acceptance criterion the `work` step carries, and the expected end. */
const scenario = (name: string, final = 'completed') =>
  `name: ${name}\nwork_item:\n  goal: the work\n  body: |\n    ## Acceptance\n    - AC1 the work is done — carried by work\nexpect:\n  final: ${final}\n`;

/**
 * A host with one registered workspace `ws` (and an unregistered `other`), a built-in lane root holding `develop`,
 * `_shared` and `_authoring`, and the workflows route served alone over the in-process station (test/station-fake.ts):
 * pf's own workflows validate, check, show and simulate judge the lanes, the station's status names the built-in lane
 * root, and the Cell `cell-a` maps ws to the project `app` (its AIHub answers the queue from `queue`,
 * `<profile>/<project>/<status>` → items) and its workflow registry (test/registry-fake.ts, `registry`). The Host's
 * [step_tiers] default row gives every step a model. `custom` is a local lane of ws written by hand.
 */
async function fixture(t: TestContext, options: { queue?: Record<string, unknown[]>; extension?: string; secondHub?: boolean } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-workflows-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ws = join(root, 'ws');
  const other = join(root, 'other');
  const state = join(root, 'state');
  const builtin = join(root, 'release', 'workflows');
  for (const dir of [ws, other, state]) await mkdir(dir);
  const station = fakeStation({ root: join(root, 'station'), cells: { default: { toml: '[step_tiers]\ndefault = ["pi:fixture/swift"]' },
    'cell-a': { server: 'http://cell-a.hub.invalid:1', workspaces: { [ws]: ['app'] } },
    ...options.secondHub ? { 'cell-b': { server: 'http://cell-b.hub.invalid:1', workspaces: { [ws]: ['web'] } } } : {} } });
  station.route('GET', '/status', ok({ version: 'dev', daemon_id: 'fake-station', workflows_dir: builtin, queue: {}, jobs: [] }));
  station.hub('GET', '/api/v1/work-items/summary', req => {
    const items = options.queue?.[`${req.profile}/${req.query.get('project')}/${req.query.get('status')}`] ?? [];
    return ok({ items, next_cursor: '', total: items.length });
  });
  await lane(join(builtin, 'develop'), { 'workflow.yaml': yaml('develop', '  - id: review\n    skill: lint\n').replace('id: work', 'id: plan'),
    'README.md': '# develop\n', 'fragments/notes.md': 'notes\n', 'assets/logo.png': 'binary?' });
  await lane(join(builtin, '_shared'), { 'steps/plan.md': '---\nname: plan\ndescription: shared plan\n---\nShared plan.\n',
    'steps/review.md': '---\nname: review\ndescription: r\n---\nReview.\n', 'skills/lint.md': '---\nname: lint\ndescription: lint\ncommands: []\n---\nLint.\n' });
  await lane(join(builtin, '_authoring'), { 'SKILL.md': '---\nname: workflow-authoring\n---\nAUTHORING-SKILL-BODY\n' });
  await lane(join(ws, '.polyforge', 'workflows', 'custom'), { 'workflow.yaml': yaml('custom'), 'steps/work.md': definition('work', 'Custom.') });
  const registry = fakeRegistry(station);
  const frames: Data[] = [];
  const sessions = { list: new Map<string, string>(), busy: new Set<string>(), dropped: [] as string[] };
  const { scope } = stubScope([{ workspace: ws, profile: 'cell-a', project: 'app' },
    ...options.secondHub ? [{ workspace: ws, profile: 'cell-b', project: 'web' }] : []], [ws]);
  const workflows = createWorkflows({ state, pf: station.pf, extension: 'extension' in options ? options.extension : extension,
    registered: () => [{ path: ws, name: 'ws' }], scope,
    broadcast: frame => frames.push(frame),
    sessions: {
      of: draftId => [...sessions.list].filter(([, draft]) => draft === draftId).map(([id]) => id),
      draftOf: id => sessions.list.get(id),
      busy: id => sessions.busy.has(id),
      drop: id => { sessions.list.delete(id); sessions.dropped.push(id); },
    } });
  const served = await serveRoute(t, workflows.handle);
  const q = (path: string) => `${path}${path.includes('?') ? '&' : '?'}workspace=${encodeURIComponent(ws)}`;
  const create = async (body: Record<string, unknown>) => served.raw('/api/workflow-drafts', { method: 'POST', body: { workspace: ws, ...body } });
  return { root, ws, other, state, builtin, station, registry, frames, sessions, workflows, served, q, create };
}

test('the list names the built-in and local lanes of a workspace with their validate verdicts and drafts, and its AIHubs', async t => {
  const f = await fixture(t);
  await lane(join(f.ws, '.polyforge', 'workflows', 'develop'), { 'workflow.yaml': yaml('develop'), 'steps/work.md': definition('work', 'Work.') });
  await lane(join(f.ws, '.polyforge', 'workflows', 'broken'), { 'workflow.yaml': broken('broken'), 'steps/work.md': definition('work', 'Work.') });
  const draft = await f.create({ name: 'notes', from: { source: 'blank' } });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const list = await f.served.raw(f.q('/api/workflows'));
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.workspace, f.ws);
  assert.equal(list.body.workflowsDir, f.builtin);
  assert.deepEqual(list.body.builtin.map((row: Data) => [row.name, row.source, row.ok, row.steps, row.description]),
    [['develop', 'builtin', true, 2, 'develop lane']]);
  assert.deepEqual(list.body.local.map((row: Data) => [row.name, row.ok, row.errors, row.shadowed]),
    [['broken', false, 1, false], ['custom', true, 0, false], ['develop', false, 1, true]]);
  assert.deepEqual(list.body.drafts.map((row: Data) => [row.lane, row.head, row.ok, row.sessionId]), [['notes', 1, true, null]]);
  // The AIHubs the workspace maps: one, with no public workflow and no lane installed yet.
  assert.deepEqual(list.body.hubs, [{ profile: 'cell-a', builtin: false, projects: ['app'], registry: 'ok', me: { id: 'usr_owner', admin: false },
    canInstall: false, catalog: [], deleted: [], installs: [] }]);
  assert.deepEqual(list.body.migration, []);
  // An unregistered workspace is a 404, a missing one a 400.
  assert.equal((await f.served.raw(`/api/workflows?workspace=${encodeURIComponent(f.other)}`)).status, 404);
  assert.equal((await f.served.raw('/api/workflows')).status, 400);
});

test('the list says why when the engine is down: no lane set to judge or list, the drafts still listed', async t => {
  const f = await fixture(t);
  const draft = await f.create({ name: 'notes', from: { source: 'blank' } });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  f.station.down();
  const list = await f.served.raw(f.q('/api/workflows'));
  assert.equal(list.status, 200);
  assert.match(list.body.issue, /daemon is not reachable/);
  assert.deepEqual([list.body.builtin, list.body.local, list.body.workflowsDir], [[], [], null]);
  assert.deepEqual(list.body.drafts.map((row: Data) => row.lane), ['notes']);
});

test('a lane detail carries pf show, the lane texts and every step definition and skill', async t => {
  const f = await fixture(t);
  const detail = await f.served.raw(f.q('/api/workflows/develop'));
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.show.name, 'develop');
  assert.equal(detail.body.texts['README.md'], '# develop\n');
  assert.equal(detail.body.texts['fragments/notes.md'], 'notes\n');
  assert.deepEqual(detail.body.definitions.plan, { from: 'shared', text: '---\nname: plan\ndescription: shared plan\n---\nShared plan.\n' });
  assert.deepEqual(detail.body.skills.review, { name: 'lint', from: 'shared', text: '---\nname: lint\ndescription: lint\ncommands: []\n---\nLint.\n' });
  assert.equal((await f.served.raw(f.q('/api/workflows/nope'))).status, 404);
  assert.equal((await f.served.raw(f.q('/api/workflows/..%2Fx'))).status, 404);
});

test('a draft is a mirror-layout lane whose rev 1 is its source; names may not shadow or take another lane', async t => {
  const f = await fixture(t);
  const blank = await f.create({ name: 'notes', from: { source: 'blank' } });
  assert.equal(blank.status, 201);
  const id = blank.body.draft.id;
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.equal(blank.body.draft.lane, 'notes');
  assert.equal(blank.body.rev.rev, 1);
  assert.equal(blank.body.rev.author, 'import');
  assert.equal(blank.body.rev.ok, true);
  assert.deepEqual(blank.body.rev.files.map((file: Data) => file.path), ['README.md', 'steps/work.md', 'workflow.yaml']);
  assert.match(blank.body.rev.files[2].text, /^name: notes$/m);
  // The rev lives in the mirror layout pf judges as a user lane of `<draft>/rev/1/ws`.
  const mirror = join(f.state, 'workflows', 'drafts', id, 'rev', '1', 'ws', '.polyforge', 'workflows', 'notes');
  assert.ok((await stat(join(mirror, 'workflow.yaml'))).isFile());
  // The rev carries pf show of its mirror (the editor's DAG and step inspector read it).
  assert.equal(blank.body.rev.show.name, 'notes');
  assert.equal(blank.body.rev.show.dir, mirror);
  assert.deepEqual(blank.body.rev.show.steps.map((step: Data) => step.id), ['work']);
  assert.deepEqual(f.frames.at(-1), { type: 'workflow-draft', draftId: id, workspace: f.ws, lane: 'notes', change: 'created', head: 1 });

  // Copying a built-in lane renames it, keeps only the authoring layout and records what it left out.
  const copy = await f.create({ name: 'my-develop', from: { source: 'builtin', lane: 'develop' } });
  assert.equal(copy.status, 201, JSON.stringify(copy.body));
  assert.deepEqual(copy.body.skipped, ['assets/logo.png']);
  assert.match(copy.body.rev.files.find((file: Data) => file.path === 'workflow.yaml').text, /^name: my-develop$/m);
  // A copy of a built-in lane is a clone: its derivation record (lane, this host's release, content hash) goes with its first publish.
  assert.match(copy.body.draft.base.derivedFrom, /^builtin:develop@dev#sha256:[0-9a-f]{64}$/);
  assert.deepEqual(copy.body.draft.base, { source: 'builtin', lane: 'develop', derivedFrom: copy.body.draft.derivedFrom });
  assert.equal(copy.body.draft.editing, false);

  // A local lane copies under its own name too: publishing that draft is how it moves to AIHub.
  const local = await f.create({ name: 'custom', from: { source: 'workspace', lane: 'custom' } });
  assert.equal(local.status, 201, JSON.stringify(local.body));
  assert.deepEqual([local.body.draft.editing, local.body.draft.base, local.body.draft.derivedFrom], [false, { source: 'workspace', lane: 'custom' }, null]);
  assert.equal((await f.create({ name: 'custom', from: { source: 'blank' } })).status, 201);

  assert.equal((await f.create({ name: 'develop', from: { source: 'blank' } })).body.code, 'name-builtin');
  assert.equal((await f.create({ name: 'x', from: { source: 'history', lane: 'custom', version: 1 } })).status, 400);
  assert.equal((await f.create({ name: 'Bad_Name', from: { source: 'blank' } })).status, 400);
  assert.equal((await f.create({ name: 'x', from: { source: 'builtin', lane: 'nope' } })).status, 404);
  assert.equal((await f.served.raw('/api/workflow-drafts', { method: 'POST', body: { workspace: f.other, name: 'x', from: { source: 'blank' } } })).status, 404);
});

test('a copied lane never carries a symlink or a nested script directory', async t => {
  const f = await fixture(t);
  const dir = join(f.ws, '.polyforge', 'workflows', 'custom');
  await lane(dir, { 'scripts/deep/run.py': 'print(1)\n', 'scripts/ok.py': 'print(2)\n' });
  await symlink('/etc/passwd', join(dir, 'steps', 'link.md'));
  const copy = await f.create({ name: 'copy', from: { source: 'workspace', lane: 'custom' } });
  assert.equal(copy.status, 201);
  assert.deepEqual(copy.body.skipped, ['scripts/deep/run.py', 'steps/link.md']);
  assert.deepEqual(copy.body.rev.files.map((file: Data) => file.path), ['scripts/ok.py', 'steps/work.md', 'workflow.yaml']);
});

test('a patch is judged on a copy: only a passing one advances the rev; a stale base or a bad path changes nothing', async t => {
  const f = await fixture(t);
  const id = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  const patch = (body: Record<string, unknown>) => f.served.raw(`/api/workflow-drafts/${id}/patch`, { method: 'POST', body });

  const good = await patch({ baseRev: 1, note: '加一步', files: [
    { path: 'workflow.yaml', op: 'edit', edits: [{ oldText: '  - id: work\n', newText: '  - id: draft\n    budget: { wall_minutes: 10 }\n  - id: work\n' }] },
    { path: 'steps/draft.md', op: 'create', text: definition('draft', 'Draft.') }] });
  assert.equal(good.status, 200, JSON.stringify(good.body));
  assert.equal(good.body.rev.rev, 2);
  assert.equal(good.body.rev.author, 'owner');
  assert.equal(good.body.rev.note, '加一步');
  assert.deepEqual(good.body.findings.map((finding: Data) => [finding.code, finding.file, finding.severity]), [['WFL-164', 'workflow.yaml', 'warning']]);
  assert.deepEqual(f.frames.at(-1), { type: 'workflow-draft', draftId: id, workspace: f.ws, lane: 'notes', change: 'rev', head: 2, author: 'owner' });

  const stale = await patch({ baseRev: 1, files: [{ path: 'README.md', op: 'replace', text: 'x' }] });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'stale-rev');
  assert.equal(stale.body.head, 2);

  for (const path of ['../x.md', '/etc/passwd', 'steps/a/b.md', 'steps\\a.md', 'notes.txt', 'scripts/run.sh', 'steps/.md', 'tests/a.yml']) {
    const bad = await patch({ baseRev: 2, files: [{ path, op: 'create', text: 'x' }] });
    assert.equal(bad.status, 422, path);
    assert.equal(bad.body.code, 'rejected');
    assert.deepEqual(bad.body.findings.map((finding: Data) => finding.code), ['WFS-LAYOUT'], path);
  }
  const big = await patch({ baseRev: 2, files: [{ path: 'README.md', op: 'replace', text: 'x'.repeat(64 * 1024 + 1) }] });
  assert.deepEqual(big.body.findings.map((finding: Data) => finding.code), ['WFS-SIZE']);
  const missing = await patch({ baseRev: 2, files: [{ path: 'README.md', op: 'edit', edits: [{ oldText: 'absent', newText: 'y' }] }] });
  assert.deepEqual(missing.body.findings.map((finding: Data) => finding.code), ['WFS-EDIT']);
  const same = await patch({ baseRev: 2, files: [{ path: 'README.md', op: 'replace', text: '# notes\n\n草稿。\n' }] });
  assert.deepEqual(same.body.findings.map((finding: Data) => finding.code), ['WFS-EMPTY']);

  // The loader refuses: its WFC errors come back with lane-relative files, and the rev stays.
  const refused = await patch({ baseRev: 2, note: 'oops', files: [{ path: 'workflow.yaml', op: 'edit', edits: [{ oldText: `contract: ${ContractVersion}`, newText: `contract: ${ContractVersion + 1}` }] }] });
  assert.equal(refused.status, 422);
  assert.deepEqual(refused.body.findings.map((finding: Data) => [finding.code, finding.file, finding.line, finding.severity, finding.rule]),
    [['WFC-101', 'workflow.yaml', 1, 'error', 'load']]);
  assert.equal(refused.body.head, 2);
  // The authoring lint refuses too: a step without its budget.
  const lint = await patch({ baseRev: 2, files: [{ path: 'workflow.yaml', op: 'edit', edits: [{ oldText: '    budget: { wall_minutes: 30 }\n', newText: '' }] }] });
  assert.equal(lint.status, 422);
  assert.deepEqual(lint.body.findings.filter((finding: Data) => finding.severity === 'error').map((finding: Data) => finding.code), ['WFL-191']);
  assert.deepEqual(f.frames.at(-1), { type: 'workflow-draft', draftId: id, workspace: f.ws, lane: 'notes', change: 'rejected', head: 2, author: 'owner' });

  const view = await f.served.raw(`/api/workflow-drafts/${id}`);
  assert.equal(view.body.draft.head, 2);
  assert.deepEqual(view.body.revs.map((rev: Data) => [rev.rev, rev.author, rev.ok]), [[1, 'import', true], [2, 'owner', true]]);
  assert.deepEqual(view.body.rejected.findings.filter((finding: Data) => finding.severity === 'error').map((finding: Data) => finding.code), ['WFL-191']);
  assert.deepEqual((await readdir(join(f.state, 'workflows', 'drafts', id))).sort(), ['draft.json', 'rejected.json', 'rev']);
  // An older rev reads as it was; a later good patch clears the rejection.
  assert.equal((await f.served.raw(`/api/workflow-drafts/${id}?rev=1`)).body.rev.files.length, 3);
  const later = await patch({ baseRev: 2, files: [{ path: 'README.md', op: 'replace', text: '# notes v2\n' }] });
  assert.equal(later.status, 200, JSON.stringify(later.body));
  assert.equal((await f.served.raw(`/api/workflow-drafts/${id}`)).body.rejected, null);
  assert.equal((await f.served.raw('/api/workflow-drafts/0123456789abcdef')).status, 404);
});

test('a draft over its total size is refused', async t => {
  const f = await fixture(t);
  const id = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  const files = Array.from({ length: 9 }, (_, index) => ({ path: `fragments/f${index}.md`, op: 'create', text: 'x'.repeat(60 * 1024) }));
  const reply = await f.served.raw(`/api/workflow-drafts/${id}/patch`, { method: 'POST', body: { baseRev: 1, files } });
  assert.equal(reply.status, 422);
  assert.deepEqual(reply.body.findings.map((finding: Data) => finding.code), ['WFS-SIZE']);
});

test('the validator unavailable refuses a patch with 503 and leaves the rev', async t => {
  const f = await fixture(t);
  const id = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  // No engine runs: pf has no built-in lane set to judge a user lane over.
  f.station.down();
  const reply = await f.served.raw(`/api/workflow-drafts/${id}/patch`, { method: 'POST', body: { baseRev: 1, files: [{ path: 'README.md', op: 'replace', text: 'y\n' }] } });
  assert.equal(reply.status, 503);
  assert.equal(reply.body.code, 'validator-unavailable');
  assert.match(reply.body.error, /no lane set/);
  f.station.up();
  assert.equal((await f.served.raw(`/api/workflow-drafts/${id}`)).body.draft.head, 1);
});

test('simulate runs pf on the rev mirror, stores the result with the rev and reports a failing scenario', async t => {
  const f = await fixture(t);
  const id = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  const auto = await f.served.raw(`/api/workflow-drafts/${id}/simulate`, { method: 'POST', body: {} });
  assert.equal(auto.status, 200, JSON.stringify(auto.body));
  assert.equal(auto.body.ok, true);
  assert.equal(auto.body.rev, 1);
  assert.deepEqual(auto.body.simulate.scenarios.map((run: Data) => run.name), ['auto:all-green']);
  // pf ran the rev's mirror directory.
  const mirror = join(f.state, 'workflows', 'drafts', id, 'rev', '1', 'ws', '.polyforge', 'workflows', 'notes');
  assert.equal(auto.body.simulate.dir, mirror);
  assert.equal((await f.served.raw(`/api/workflow-drafts/${id}`)).body.rev.simulate.scenarios.length, 1);
  assert.equal(f.frames.at(-1)!.change, 'simulated');

  const upsert = await f.served.raw(`/api/workflow-drafts/${id}/patch`, { method: 'POST', body: { baseRev: 1,
    files: [{ path: 'tests/red.yaml', op: 'create', text: scenario('red', 'blocked') }, { path: 'tests/green.yaml', op: 'create', text: scenario('green') }] } });
  assert.equal(upsert.status, 200, JSON.stringify(upsert.body));
  const all = await f.served.raw(`/api/workflow-drafts/${id}/simulate`, { method: 'POST', body: { auto: false } });
  assert.equal(all.body.ok, false);
  assert.deepEqual(all.body.simulate.scenarios.map((run: Data) => [run.name, run.ok]), [['green', true], ['red', false]]);
  const one = await f.served.raw(`/api/workflow-drafts/${id}/simulate`, { method: 'POST', body: { scenario: 'tests/green.yaml', auto: false } });
  assert.equal(one.body.ok, true);
  const mirror2 = join(f.state, 'workflows', 'drafts', id, 'rev', '2', 'ws', '.polyforge', 'workflows', 'notes');
  assert.deepEqual(one.body.simulate.scenarios.map((run: Data) => run.file), [join(mirror2, 'tests', 'green.yaml')]);
  assert.equal((await f.served.raw(`/api/workflow-drafts/${id}/simulate`, { method: 'POST', body: { scenario: '../x.yaml' } })).status, 400);
  assert.equal((await f.served.raw(`/api/workflow-drafts/${id}/simulate`, { method: 'POST', body: { rev: 1, auto: false } })).status, 400);
  // The rev no longer loads (its mirror changed on disk): pf refuses to run it.
  await writeFile(join(mirror2, 'workflow.yaml'), broken('notes'));
  const crash = await f.served.raw(`/api/workflow-drafts/${id}/simulate`, { method: 'POST', body: {} });
  assert.equal(crash.status, 200);
  assert.deepEqual([crash.body.ok, crash.body.simulate], [false, null]);
  assert.match(crash.body.error, /does not load/);
});

// The list's search matches step ids (WorkflowRow.stepIds, from pf workflows); a draft whose head is exactly what the
// workspace runs says so (DraftRow.matchesPublished), so the lane does not read as having unpublished changes.
/** The publish review of a draft's rev and the POST that publishes exactly it (`input` overrides what is sent). */
async function publishDraft(f: Awaited<ReturnType<typeof fixture>>, id: string, rev?: number, input: Record<string, unknown> = {}) {
  const preview = await f.served.raw(`/api/workflow-drafts/${id}/publish${rev ? `?rev=${rev}` : ''}`);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const done = await f.served.raw(`/api/workflow-drafts/${id}/publish`, { method: 'POST', headers: { origin }, body: { rev: preview.body.rev,
    profile: preview.body.profile, base: preview.body.base, contentHash: preview.body.contentHash, reviewHash: preview.body.reviewHash, ...input } });
  return { preview: preview.body, done };
}

const notesFiles = { 'workflow.yaml': yaml('shared-x'), 'steps/work.md': definition('work', 'Shared.') };

test('the list gives each lane its step ids and marks a draft whose head is the version it published', async t => {
  const f = await fixture(t);
  const id = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  const list = async () => (await f.served.raw(f.q('/api/workflows'))).body;
  let body = await list();
  assert.deepEqual(body.builtin.map((row: Data) => [row.name, row.stepIds]), [['develop', ['plan', 'review']]]);
  assert.deepEqual(body.local.map((row: Data) => [row.name, row.stepIds]), [['custom', ['work']]]);
  assert.deepEqual(body.drafts.map((row: Data) => [row.id, row.matchesPublished, row.published]), [[id, false, null]]);

  const { done } = await publishDraft(f, id);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  body = await list();
  // The workspace is not written: the published workflow is listed under its AIHub, the draft beside it.
  assert.deepEqual(body.local.map((row: Data) => row.name), ['custom']);
  assert.deepEqual(body.hubs[0].catalog.map((row: Data) => [row.name, row.latest, row.publisher, row.mine, row.canDelete, row.drafts]),
    [['notes', 1, 'Owner', true, true, [id]]]);
  assert.deepEqual(body.drafts.map((row: Data) => [row.id, row.matchesPublished, row.published]), [[id, true, { profile: 'cell-a', version: 1 }]]);
  // A change in the draft makes them differ again.
  await f.served.raw(`/api/workflow-drafts/${id}/patch`, { method: 'POST', body: { baseRev: 1, files: [{ path: 'README.md', op: 'replace', text: '# v2\n' }] } });
  assert.deepEqual((await list()).drafts.map((row: Data) => [row.head, row.matchesPublished]), [[2, false]]);
});

test('publishing uploads the reviewed rev to AIHub: the script contents reviewed, base the optimistic lock, the workspace untouched', async t => {
  const f = await fixture(t);
  const id = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  const script = 'print("lint")\n';
  const patched = await f.served.raw(`/api/workflow-drafts/${id}/patch`, { method: 'POST', body: { baseRev: 1,
    files: [{ path: 'scripts/lint.py', op: 'create', text: script }, { path: 'workflow.yaml', op: 'edit', edits: [{ oldText: '    budget', newText: '    hub: { verbs: [get] }\n    budget' }] }] } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  const workspaceBefore = (await readdir(join(f.ws, '.polyforge', 'workflows'), { recursive: true })).sort();

  const preview = await f.served.raw(`/api/workflow-drafts/${id}/publish`);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual([preview.body.ok, preview.body.blockers, preview.body.rev, preview.body.profile, preview.body.profiles],
    [true, [], 2, 'cell-a', [{ profile: 'cell-a', builtin: false }]]);
  // A new workflow is every key's; installed with its first version only when asked.
  assert.deepEqual([preview.body.scope, preview.body.project, preview.body.install], [undefined, undefined, false]);
  // A new workflow: based on nothing (v0), becoming v1, the whole lane its diff.
  assert.deepEqual([preview.body.name, preview.body.exists, preview.body.base, preview.body.version], ['notes', false, 0, 1]);
  assert.match(preview.body.contentHash, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(preview.body.review.map((item: Data) => [item.kind, item.path, item.sha256 ?? item.value, item.text]),
    [['key', 'steps[0](work).hub.verbs', 'get', undefined], ['script', 'scripts/lint.py', sha(script), script]]);
  assert.deepEqual(preview.body.diff.map((file: Data) => [file.path, file.status]),
    [['README.md', 'added'], ['scripts/lint.py', 'added'], ['steps/work.md', 'added'], ['workflow.yaml', 'added']]);
  assert.deepEqual(preview.body.looser, []);
  const body = { rev: 2, profile: 'cell-a', base: 0, contentHash: preview.body.contentHash, reviewHash: preview.body.reviewHash };
  const publish = (input: Record<string, unknown>, headers: Record<string, string> = { origin }) =>
    f.served.raw(`/api/workflow-drafts/${id}/publish`, { method: 'POST', body: input, headers });

  assert.equal((await publish(body, {})).status, 403);
  const unreviewed = await publish({ ...body, reviewHash: sha('[]') });
  assert.equal(unreviewed.status, 409);
  assert.equal(unreviewed.body.code, 'stale-preview');
  assert.equal(unreviewed.body.preview.reviewHash, preview.body.reviewHash);
  assert.equal((await publish({ ...body, contentHash: 'sha256:' + sha('x') })).body.code, 'stale-preview');
  assert.equal((await publish({ ...body, profile: 'other' })).status, 404);
  assert.equal(f.registry.workflows.size, 0);

  const done = await publish(body);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.lane, done.body.profile, done.body.version, done.body.contentHash, done.body.installed],
    ['notes', 'cell-a', 1, preview.body.contentHash, false]);
  const stored = f.registry.workflows.get('notes')!;
  assert.deepEqual([stored.publisher_user_id, stored.derived_from, stored.versions.map(row => row.content_hash)],
    ['usr_owner', null, [preview.body.contentHash]]);
  assert.equal(f.registry.installs.size, 0, 'published without install: nothing installed');
  assert.deepEqual(stored.versions[0].files.map(file => file.path), ['README.md', 'scripts/lint.py', 'steps/work.md', 'workflow.yaml']);
  assert.deepEqual((await readdir(join(f.ws, '.polyforge', 'workflows'), { recursive: true })).sort(), workspaceBefore);
  assert.deepEqual(f.frames.slice(-2), [{ type: 'workflow-draft', draftId: id, workspace: f.ws, lane: 'notes', change: 'published', head: 2 },
    { type: 'workflows', workspace: f.ws, profile: 'cell-a', lane: 'notes', change: 'published' }]);
  const view = await f.served.raw(`/api/workflow-drafts/${id}`);
  assert.deepEqual([view.body.draft.editing, view.body.published], [true, { profile: 'cell-a', version: 1, rev: 2 }]);

  // The next version is reviewed against v1; a version landing meanwhile makes that review stale.
  await f.served.raw(`/api/workflow-drafts/${id}/patch`, { method: 'POST', body: { baseRev: 2, files: [{ path: 'README.md', op: 'replace', text: '# v2\n' }] } });
  const second = await f.served.raw(`/api/workflow-drafts/${id}/publish?rev=3`);
  assert.deepEqual([second.body.exists, second.body.base, second.body.version, second.body.latest], [true, 1, 2, 1]);
  assert.deepEqual(second.body.diff.map((file: Data) => [file.path, file.status, file.patch]), [['README.md', 'modified', '@@ -1,3 +1,1 @@\n-# notes\n-\n-草稿。\n+# v2']]);
  f.registry.seed('notes', { 'workflow.yaml': yaml('notes'), 'steps/work.md': definition('work', 'Elsewhere.') });
  const late = await publish({ rev: 3, profile: 'cell-a', base: 1, contentHash: second.body.contentHash, reviewHash: second.body.reviewHash });
  assert.equal(late.status, 409);
  assert.equal(late.body.code, 'stale-preview');
  assert.deepEqual([late.body.preview.base, late.body.preview.version], [2, 3]);
  const v3 = await publish({ rev: 3, profile: 'cell-a', base: 2, contentHash: late.body.preview.contentHash, reviewHash: late.body.preview.reviewHash });
  assert.equal(v3.status, 200, JSON.stringify(v3.body));
  assert.equal(v3.body.version, 3);
  // The editor's diff against the last publish compares with the rev it published.
  const diff = await f.served.raw(`/api/workflow-drafts/${id}/diff?from=published`);
  assert.deepEqual(diff.body.files, []);
});

test('a draft from a public version continues it under its own name, clones it under another, and only its publisher adds versions', async t => {
  const f = await fixture(t);
  f.registry.seed('shared-x', notesFiles, 'usr_other');
  f.registry.seed('shared-x', { ...notesFiles, 'README.md': '# v2\n' }, 'usr_other');
  const clone = await f.create({ name: 'my-x', from: { source: 'public', profile: 'cell-a', name: 'shared-x', version: 1 } });
  assert.equal(clone.status, 201, JSON.stringify(clone.body));
  assert.deepEqual([clone.body.draft.base, clone.body.draft.derivedFrom, clone.body.draft.editing],
    [{ source: 'public', profile: 'cell-a', name: 'shared-x', version: 1 }, 'shared-x@v1', false]);
  assert.match(clone.body.rev.files.find((file: Data) => file.path === 'workflow.yaml').text, /^name: my-x$/m);
  assert.equal(clone.body.rev.note, '来自 shared-x@v1');
  const { preview, done } = await publishDraft(f, clone.body.draft.id);
  assert.deepEqual([preview.base, preview.derivedFrom], [0, 'shared-x@v1']);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(f.registry.workflows.get('my-x')!.derived_from, 'shared-x@v1');

  // The newest version by default; the same name continues the workflow — its publisher alone adds a version.
  const same = await f.create({ name: 'shared-x', from: { source: 'public', profile: 'cell-a', name: 'shared-x' } });
  assert.deepEqual([same.body.draft.base.version, same.body.draft.derivedFrom, same.body.draft.editing], [2, null, true]);
  await f.served.raw(`/api/workflow-drafts/${same.body.draft.id}/patch`, { method: 'POST', body: { baseRev: 1, files: [{ path: 'README.md', op: 'replace', text: '# mine\n' }] } });
  const refused = await publishDraft(f, same.body.draft.id);
  assert.deepEqual([refused.preview.base, refused.preview.ok], [2, true]);
  assert.equal(refused.done.status, 403, JSON.stringify(refused.done.body));
  assert.deepEqual([refused.done.body.code, refused.done.body.outcome], ['AUTH-403', 'refused']);
  assert.equal(f.registry.workflows.get('shared-x')!.versions.length, 2);

  assert.equal((await f.create({ name: 'y', from: { source: 'public', profile: 'cell-a', name: 'nope' } })).status, 404);
  assert.equal((await f.create({ name: 'y', from: { source: 'public', profile: 'other', name: 'shared-x' } })).status, 404);
});

test('a publish whose rev fails the checks is refused; an AIHub without the registry greys publishing and installing out', async t => {
  const f = await fixture(t);
  const copy = await f.create({ name: 'my-develop', from: { source: 'builtin', lane: 'develop' } });
  await writeFile(join(f.state, 'workflows', 'drafts', copy.body.draft.id, 'rev', '1', 'ws', '.polyforge', 'workflows', 'my-develop', 'workflow.yaml'),
    yaml('my-develop').replace('id: work', 'id: plan').replace('    budget: { wall_minutes: 30 }\n', ''));
  const { preview, done } = await publishDraft(f, copy.body.draft.id);
  assert.equal(preview.ok, false);
  assert.match(preview.blockers.join(' '), /check finds 1 error/);
  assert.equal(done.status, 409);
  assert.equal(done.body.code, 'checks-failed');
  assert.equal(f.registry.workflows.size, 0);

  f.registry.absent = true;
  const list = await f.served.raw(f.q('/api/workflows'));
  assert.deepEqual([list.body.hubs[0].registry, list.body.hubs[0].issue], ['absent', oldProgramText]);
  const blank = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  const old = await f.served.raw(`/api/workflow-drafts/${blank}/publish`);
  assert.deepEqual([old.status, old.body.code, old.body.error], [501, 'registry-absent', oldProgramText]);
  const installs = await f.served.raw('/api/workflow-installs?profile=cell-a');
  assert.deepEqual([installs.status, installs.body.registry, installs.body.issue], [200, 'absent', oldProgramText]);
});

// owner 12-06: a current AIHub whose database lacks the registry must not read "too old" — pf tells it apart by probing
// GET /api/v1/fleet/live (same release as the registry); the page still greys publishing and installing out.
const oldProgramText = '这个 AIHub 的程序版本过旧，不支持公共工作流，请 AIHub 管理员升级；草稿仍可在本工作空间使用。';
const unmigratedText = '这个 AIHub 还没开通公共工作流（要等 v0.3.1 的数据库升级）；草稿仍可在本工作空间使用。';

test('a current AIHub whose database lacks the registry says it is not enabled yet, never that it is too old', async t => {
  const f = await fixture(t);
  f.registry.absent = true;
  f.registry.current = true;
  const list = await f.served.raw(f.q('/api/workflows'));
  assert.deepEqual([list.body.hubs[0].registry, list.body.hubs[0].issue], ['absent', unmigratedText]);
  const blank = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  const refused = await f.served.raw(`/api/workflow-drafts/${blank}/publish`);
  assert.deepEqual([refused.status, refused.body.code, refused.body.error], [501, 'registry-absent', unmigratedText]);
  const installs = await f.served.raw('/api/workflow-installs?profile=cell-a');
  assert.deepEqual([installs.status, installs.body.registry, installs.body.issue], [200, 'absent', unmigratedText]);
});

test('with two AIHubs mapped, an old one chosen by default still names both, so the review can move to the other', async t => {
  const f = await fixture(t, { secondHub: true });
  f.registry.absentOn.add('cell-a');
  const id = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  const old = await f.served.raw(`/api/workflow-drafts/${id}/publish`);
  assert.deepEqual([old.status, old.body.code, old.body.profile, old.body.profiles.map((row: Data) => row.profile)],
    [501, 'registry-absent', 'cell-a', ['cell-a', 'cell-b']]);
  const other = await f.served.raw(`/api/workflow-drafts/${id}/publish?profile=cell-b`);
  assert.deepEqual([other.status, other.body.profile, other.body.ok], [200, 'cell-b', true]);
  const list = await f.served.raw(f.q('/api/workflows'));
  assert.deepEqual(list.body.hubs.map((hub: Data) => [hub.profile, hub.registry, hub.projects]),
    [['cell-a', 'absent', ['app']], ['cell-b', 'ok', ['web']]]);
});

test('a new workflow is every key\'s; published with install it is installed for every project at once; no scope, no widen', async t => {
  const f = await fixture(t);
  const id = (await f.create({ name: 'wide', from: { source: 'blank' } })).body.draft.id;
  const preview = await f.served.raw(`/api/workflow-drafts/${id}/publish?install=1`);
  assert.deepEqual([preview.status, preview.body.install, preview.body.scope], [200, true, undefined]);
  const done = await f.served.raw(`/api/workflow-drafts/${id}/publish`, { method: 'POST', headers: { origin }, body: { rev: 1, profile: 'cell-a', base: 0,
    contentHash: preview.body.contentHash, reviewHash: preview.body.reviewHash, install: true } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.installed, [...f.registry.installs.keys()]], [true, ['wide']]);
  const row = (await f.served.raw(f.q('/api/workflows'))).body.hubs[0];
  assert.deepEqual([row.catalog[0].scope, row.catalog[0].project, row.installs.map((item: Data) => [item.name, item.version])], [undefined, undefined, [['wide', 1]]]);
  assert.equal((await f.served.raw('/api/public-workflows/wide/widen?profile=cell-a', { method: 'POST', body: {}, headers: { origin } })).status, 404);
});

test('a public version reads its files and its diff to the newest; deleting needs the name typed and leaves a readable, clonable tombstone', async t => {
  const f = await fixture(t);
  f.registry.seed('shared-x', notesFiles, 'usr_other');
  f.registry.seed('shared-x', { ...notesFiles, 'README.md': '# v2\n' }, 'usr_other');
  const detail = await f.served.raw(`/api/public-workflows/shared-x?profile=cell-a&workspace=${encodeURIComponent(f.ws)}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.deepEqual([detail.body.version, detail.body.show.name, detail.body.show.source, detail.body.workflow.versions.map((row: Data) => row.version)],
    [2, 'shared-x', 'public', [2, 1]]);
  assert.deepEqual([detail.body.workflow.mine, detail.body.workflow.canDelete, detail.body.workflow.publisher], [false, false, 'usr_other']);
  assert.equal(detail.body.texts['README.md'], '# v2\n');
  assert.deepEqual(detail.body.definitions.work, { from: 'lane', text: definition('work', 'Shared.') });
  const v1 = await f.served.raw('/api/public-workflows/shared-x?profile=cell-a&version=1');
  assert.deepEqual([v1.body.version, v1.body.texts['README.md']], [1, undefined]);
  const version = await f.served.raw('/api/public-workflows/shared-x/versions/1?profile=cell-a');
  assert.equal(version.status, 200, JSON.stringify(version.body));
  assert.deepEqual([version.body.version.version, version.body.latest, Object.keys(version.body.files).sort()], [1, 2, ['steps/work.md', 'workflow.yaml']]);
  assert.deepEqual(version.body.diff.map((file: Data) => [file.path, file.status]), [['README.md', 'added']]);
  assert.equal((await f.served.raw('/api/public-workflows/shared-x/versions/9?profile=cell-a')).status, 404);
  assert.equal((await f.served.raw('/api/public-workflows/nope?profile=cell-a')).status, 404);
  assert.equal((await f.served.raw('/api/public-workflows/shared-x')).status, 400);

  const remove = (query: string, headers: Record<string, string> = { origin }) =>
    f.served.raw(`/api/public-workflows/shared-x?profile=cell-a${query}`, { method: 'DELETE', headers });
  assert.equal((await remove('&confirm=shared-x', {})).status, 403);
  assert.equal((await remove('&confirm=shared')).status, 400);
  // Only its publisher or an admin deletes it: AIHub refuses anyone else.
  const refused = await remove('&confirm=shared-x');
  assert.deepEqual([refused.status, refused.body.code, refused.body.outcome], [403, 'AUTH-403', 'refused']);
  f.registry.me = { ...f.registry.me, role: 'admin' };
  assert.equal((await f.served.raw(f.q('/api/workflows'))).body.hubs[0].catalog[0].canDelete, true);
  const done = await remove('&confirm=shared-x');
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.status, done.body.latest], ['deleted', 2]);
  assert.deepEqual(f.frames.at(-1), { type: 'workflows', profile: 'cell-a', lane: 'shared-x', change: 'public-deleted' });
  const list = await f.served.raw(f.q('/api/workflows'));
  assert.deepEqual([list.body.hubs[0].catalog, list.body.hubs[0].deleted.map((row: Data) => [row.name, row.latest, row.canDelete])], [[], [['shared-x', 2, false]]]);
  assert.equal((await f.served.raw('/api/public-workflows/shared-x/versions/1?profile=cell-a')).status, 200);
  const taken = await f.create({ name: 'mine-x', from: { source: 'public', profile: 'cell-a', name: 'shared-x', version: 1 } });
  assert.equal(taken.status, 201, JSON.stringify(taken.body));
});

test('installing reviews the version judged here, installs exactly it, upgrades with the re-pin and uninstalls', async t => {
  const queued = (id: string, bundle: string) => ({ id, slug: `app#${id}`, project: 'app', status: 'ready', goal: id, bundle_name: bundle, created_at: '2026-12-01T00:00:00Z' });
  const f = await fixture(t, { queue: { 'cell-a/app/ready': [queued('wi_1', 'shared-x'), queued('wi_2', 'develop'), queued('wi_3', 'shared-x')] } });
  f.registry.seed('shared-x', notesFiles, 'usr_other');
  f.registry.seed('shared-x', { ...notesFiles, 'README.md': '# v2\n' }, 'usr_other');
  const plan = (version: number) => f.served.raw(`/api/workflow-installs/plan?profile=cell-a&name=shared-x&version=${version}&workspace=${encodeURIComponent(f.ws)}`);
  const first = await plan(1);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual([first.body.version, first.body.latest, first.body.from, first.body.looser, first.body.blockers, first.body.queued], [1, 2, null, [], [], 2]);
  assert.deepEqual(first.body.diff.map((file: Data) => [file.path, file.status]), [['steps/work.md', 'added'], ['workflow.yaml', 'added']]);
  const put = (body: Record<string, unknown>, headers: Record<string, string> = { origin }) => f.served.raw('/api/workflow-installs', { method: 'PUT', body, headers });
  assert.equal((await put({ profile: 'cell-a', name: 'shared-x', version: 1 }, {})).status, 403);
  assert.equal((await put({ profile: 'cell-a', name: 'shared-x' })).status, 400);
  const installed = await put({ profile: 'cell-a', name: 'shared-x', version: 1 });
  assert.equal(installed.status, 200, JSON.stringify(installed.body));
  assert.deepEqual([installed.body.install.version, installed.body.install.latest, installed.body.from], [1, 2, null]);
  assert.deepEqual(f.frames.at(-1), { type: 'workflows', profile: 'cell-a', lane: 'shared-x', change: 'installed' });
  const listed = await f.served.raw(f.q('/api/workflows'));
  assert.deepEqual(listed.body.hubs[0].installs.map((row: Data) => [row.name, row.version, row.latest, row.status]), [['shared-x', 1, 2, 'active']]);

  // The upgrade shows v1 → v2 and moves the unclaimed work items unless told not to.
  const upgrade = await plan(2);
  assert.deepEqual([upgrade.body.from.version, upgrade.body.diff.map((file: Data) => [file.path, file.status])], [1, [['README.md', 'added']]]);
  f.registry.unclaimed.set('shared-x', ['wi_1']);
  const kept = await put({ profile: 'cell-a', name: 'shared-x', version: 2, repinUnclaimed: false });
  assert.deepEqual([kept.body.install.version, kept.body.repinned], [2, []]);
  const moved = await put({ profile: 'cell-a', name: 'shared-x', version: 1 });
  assert.deepEqual([moved.body.install.version, moved.body.repinned, moved.body.from.version], [1, ['wi_1'], 2]);

  const removed = await f.served.raw('/api/workflow-installs?profile=cell-a&name=shared-x', { method: 'DELETE', headers: { origin } });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.removed.version, 1);
  assert.deepEqual((await f.served.raw('/api/workflow-installs?profile=cell-a')).body.installs, []);
  const again = await f.served.raw('/api/workflow-installs?profile=cell-a&name=shared-x', { method: 'DELETE', headers: { origin } });
  assert.deepEqual([again.status, again.body.code], [404, 'CORE-404']);
});

test('a step looser than the default access (OD-AM15): a clone and an install are written only once confirmed; the publish review lists it', async t => {
  const f = await fixture(t);
  const open = { 'workflow.yaml': yaml('net-x', '    access: { network: open }\n'), 'steps/work.md': definition('work', 'Fetch.') };
  f.registry.seed('net-x', open, 'usr_other');
  const looser = [{ step: 'work', key: 'network', value: 'open' }];
  const refused = await f.create({ name: 'my-net', from: { source: 'public', profile: 'cell-a', name: 'net-x' } });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.deepEqual([refused.body.code, refused.body.looser], ['relaxations', looser]);
  assert.deepEqual(await readdir(join(f.state, 'workflows', 'drafts')), []);
  const clone = await f.create({ name: 'my-net', from: { source: 'public', profile: 'cell-a', name: 'net-x' }, confirmRelaxations: true });
  assert.equal(clone.status, 201, JSON.stringify(clone.body));
  // Confirmed in a clone of the version: recorded on this host (pf's library, as for an install), never in AIHub.
  const record = join(f.station.env.POLYFORGE_DATA_DIR, 'lane-confirmations.json');
  const hash = f.registry.workflows.get('net-x')!.versions[0].content_hash;
  const confirmed = async () => JSON.parse(await readFile(record, 'utf8')).confirmed.map((row: Data) => [row.hash, row.name, row.version, row.keys]);
  assert.deepEqual(await confirmed(), [[hash, 'net-x', 1, ['work.network=open']]]);
  // Its publish review names the looser key (AIHub keeps the summary; whoever installs or clones it confirms it).
  const preview = await f.served.raw(`/api/workflow-drafts/${clone.body.draft.id}/publish`);
  assert.deepEqual(preview.body.looser, looser);

  const plan = await f.served.raw('/api/workflow-installs/plan?profile=cell-a&name=net-x&version=1');
  assert.deepEqual([plan.status, plan.body.looser, plan.body.blockers], [200, looser, []]);
  const put = (body: Record<string, unknown>) => f.served.raw('/api/workflow-installs', { method: 'PUT', headers: { origin },
    body: { profile: 'cell-a', name: 'net-x', version: 1, ...body } });
  const unconfirmed = await put({});
  assert.equal(unconfirmed.status, 409, JSON.stringify(unconfirmed.body));
  assert.match(unconfirmed.body.error, /looser than the default access/);
  assert.equal(f.registry.installs.size, 0);
  assert.equal((await put({ confirmRelaxations: true })).status, 200);
  assert.deepEqual([...f.registry.installs.values()].map(row => [row.name, row.version]), [['net-x', 1]]);
  assert.deepEqual(await confirmed(), [[hash, 'net-x', 1, ['work.network=open']]]);
});

test('确认并继续: a parked work item\'s pinned public version names the looser keys this host has not confirmed; confirming records them here', async t => {
  const f = await fixture(t);
  const open = { 'workflow.yaml': yaml('net-x', '    access: { network: open }\n'), 'steps/work.md': definition('work', 'Fetch.') };
  const hash = f.registry.seed('net-x', open, 'usr_other').content_hash;
  const item = (wi: string, pin: unknown) => ({ id: wi, slug: `app#${wi.slice(-1)}`, seq: 1, project: 'app', goal: 'g', status: 'parked', priority: 'normal',
    reporter: 'usr_owner', bundle_name: 'net-x', created_at: '2026-12-05T00:00:00Z', updated_at: '2026-12-05T00:00:00Z', lane_pin: pin });
  f.station.hub('GET', '/api/v1/work-items/{wi}', req => {
    const wi = req.path.split('/')[4];
    return ok(wi === 'wi_built1' ? item(wi, { source: 'builtin', name: 'develop' }) : item(wi, { source: 'public', name: 'net-x', version: 1, hash }));
  });
  const read = (wi: string) => f.served.raw(`/api/workflow-confirmations?profile=cell-a&wi=${wi}`);
  const first = await read('wi_pub1');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual([first.body.pin, first.body.looser, first.body.unconfirmed],
    [{ name: 'net-x', version: 1, hash }, ['work.network=open'], ['work.network=open']]);
  assert.deepEqual((await read('wi_built1')).body.pin, null);
  assert.equal((await read(encodeURIComponent('not a ref'))).status, 404);

  const confirm = (body: Record<string, unknown>, headers: Record<string, string> = { origin }) =>
    f.served.raw('/api/workflow-confirmations', { method: 'POST', headers, body: { profile: 'cell-a', wi: 'wi_pub1', hash, keys: ['work.network=open'], ...body } });
  assert.equal((await confirm({}, {})).status, 403);
  assert.equal((await confirm({ hash: 'sha256:' + '0'.repeat(64) })).body.code, 'stale-preview');
  assert.equal((await confirm({ keys: ['other.network=open'] })).body.code, 'stale-preview');
  f.station.hub('POST', '/api/v1/work-items/{wi}/resume-parked', ok({ id: 'wi_pub1' }));
  f.station.route('POST', '/jobs/{wi}/claim', ok({ claimed: true }));
  const done = await confirm({});
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.confirmed, done.body.resumed], [['work.network=open'], true]);
  // Then pf resume's blocked door: AIHub's resume-parked, and this station's claim.
  assert.ok(f.station.seen.some(line => line === 'cell-a|POST /aihub/api/v1/work-items/wi_pub1/resume-parked {"to":"ready"}'), f.station.seen.join('\n'));
  assert.ok(f.station.seen.some(line => line.startsWith('cell-a|POST /jobs/wi_pub1/claim ') && line.includes('"resume":true')), f.station.seen.join('\n'));
  // Recorded on this host (the Host data dir), never in AIHub: nothing is left to confirm.
  const record = JSON.parse(await readFile(join(f.station.env.POLYFORGE_DATA_DIR, 'lane-confirmations.json'), 'utf8'));
  assert.deepEqual(record.confirmed.map((row: Data) => [row.hash, row.name, row.version, row.keys, row.by]), [[hash, 'net-x', 1, ['work.network=open'], 'host page']]);
  assert.deepEqual((await read('wi_pub1')).body.unconfirmed, []);
});

test('the migration offers the local lanes dev.30\'s editor published, reading its history only, and publishes and installs one once', async t => {
  const f = await fixture(t);
  const history = join(f.state, 'workflows', 'history', sha(f.ws).slice(0, 16));
  const version = async (lane: string, n: number, extra: Record<string, unknown> = {}) => {
    await mkdir(join(history, lane, String(n), 'lane'), { recursive: true });
    await writeFile(join(history, lane, String(n), 'meta.json'), JSON.stringify({ version: n, at: 1, contentHash: 'x', ...extra }));
  };
  await version('custom', 1);
  await version('custom', 2);
  // A lane whose last version is its delete, and one no longer in the workspace, are not offered.
  await lane(join(f.ws, '.polyforge', 'workflows', 'gone'), { 'workflow.yaml': yaml('gone'), 'steps/work.md': definition('work', 'Gone.') });
  await version('gone', 1);
  await version('gone', 2, { deleted: true });
  await version('elsewhere', 1);
  const tree = async () => (await readdir(join(f.state, 'workflows', 'history'), { recursive: true })).sort();
  const before = await tree();
  assert.deepEqual((await f.served.raw(f.q('/api/workflows'))).body.migration, [{ lane: 'custom', published: [] }]);

  const preview = await f.served.raw(f.q('/api/workflow-migrations?lane=custom&profile=cell-a'));
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual([preview.body.name, preview.body.base, preview.body.version, preview.body.install, preview.body.ok], ['custom', 0, 1, true, true]);
  assert.equal((await f.served.raw(f.q('/api/workflow-migrations?lane=gone&profile=cell-a'))).status, 404);
  const migrate = (body: Record<string, unknown>) => f.served.raw('/api/workflow-migrations', { method: 'POST', headers: { origin },
    body: { workspace: f.ws, lane: 'custom', profile: 'cell-a', contentHash: preview.body.contentHash, reviewHash: preview.body.reviewHash, ...body } });
  assert.equal((await migrate({ contentHash: 'sha256:' + sha('x') })).body.code, 'stale-preview');
  const done = await migrate({});
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.version, done.body.installed], [1, true]);
  assert.deepEqual([...f.registry.installs.values()].map(row => [row.name, row.version]), [['custom', 1]]);
  // Once: the name is on that AIHub now. The local lane and dev.30's history are left as they were.
  assert.deepEqual((await f.served.raw(f.q('/api/workflows'))).body.migration, [{ lane: 'custom', published: ['cell-a'] }]);
  assert.equal((await migrate({})).body.code, 'stale-preview');
  assert.deepEqual(await tree(), before);
  assert.equal(await readFile(join(f.ws, '.polyforge', 'workflows', 'custom', 'workflow.yaml'), 'utf8'), yaml('custom'));
});

test('the editor no longer writes a workspace: the local-lane delete and the host history routes are gone', async t => {
  const f = await fixture(t);
  for (const path of ['/api/workflows/custom/history', '/api/workflows/custom/history/1', '/api/workflows/custom/delete']) {
    assert.equal((await f.served.raw(f.q(path))).status, 404, path);
  }
  assert.equal((await f.served.raw(f.q('/api/workflows/custom'), { method: 'DELETE', headers: { origin } })).status, 405);
  assert.equal(await readFile(join(f.ws, '.polyforge', 'workflows', 'custom', 'workflow.yaml'), 'utf8'), yaml('custom'));
});

test('deleting a draft removes its workflow-author session unless that session runs', async t => {
  const f = await fixture(t);
  const id = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  f.sessions.list.set('session-a', id);
  f.sessions.busy.add('session-a');
  assert.equal((await f.served.raw(`/api/workflow-drafts/${id}`)).body.sessionId, 'session-a');
  const busy = await f.served.raw(`/api/workflow-drafts/${id}`, { method: 'DELETE' });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, 'session-busy');
  f.sessions.busy.clear();
  const done = await f.served.raw(`/api/workflow-drafts/${id}`, { method: 'DELETE' });
  assert.equal(done.status, 200);
  assert.deepEqual(done.body, { ok: true, id, sessions: ['session-a'] });
  assert.deepEqual(f.sessions.dropped, ['session-a']);
  assert.deepEqual(await readdir(join(f.state, 'workflows', 'drafts')), []);
  assert.equal(f.workflows.draft(id), undefined);
  assert.deepEqual(f.frames.at(-1), { type: 'workflow-draft', draftId: id, workspace: f.ws, lane: 'notes', change: 'deleted', head: null });
});

test('the diff route compares two revs, or a rev with the rev the draft published last', async t => {
  const f = await fixture(t);
  const id = (await f.create({ name: 'custom', from: { source: 'workspace', lane: 'custom' } })).body.draft.id;
  // Not published yet: the last publish is nothing.
  assert.deepEqual((await f.served.raw(`/api/workflow-drafts/${id}/diff`)).body.files.map((file: Data) => [file.path, file.status]),
    [['steps/work.md', 'added'], ['workflow.yaml', 'added']]);
  assert.equal((await publishDraft(f, id)).done.status, 200);
  await f.served.raw(`/api/workflow-drafts/${id}/patch`, { method: 'POST', body: { baseRev: 1,
    files: [{ path: 'steps/work.md', op: 'replace', text: definition('work', 'Changed.') }, { path: 'README.md', op: 'create', text: 'r\n' }] } });
  const published = await f.served.raw(`/api/workflow-drafts/${id}/diff`);
  assert.equal(published.status, 200);
  assert.equal(published.body.from, 'published');
  assert.equal(published.body.to, 2);
  assert.deepEqual(published.body.files.map((file: Data) => [file.path, file.status, file.added, file.removed]),
    [['README.md', 'added', 1, 0], ['steps/work.md', 'modified', 1, 1]]);
  assert.equal(published.body.files[1].patch, '@@ -2,4 +2,4 @@\n name: work\n description: work step\n ---\n-Custom.\n+Changed.');
  const revs = await f.served.raw(`/api/workflow-drafts/${id}/diff?from=2&to=1`);
  assert.deepEqual(revs.body.files.map((file: Data) => [file.path, file.status]), [['README.md', 'removed'], ['steps/work.md', 'modified']]);
  const empty = await f.served.raw(`/api/workflow-drafts/${id}/diff?from=empty&to=1`);
  assert.equal(empty.body.files.length, 2);
  assert.equal((await f.served.raw(`/api/workflow-drafts/${id}/diff?from=9`)).status, 404);
});

test('the wf_* bridge reads the draft and the built-in tree, patches through the same channel and never leaves its roots', async t => {
  const f = await fixture(t);
  const id = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  const call = async (tool: string, args: Record<string, unknown> = {}) => JSON.parse(await f.workflows.call(id, JSON.stringify({ tool, args })));
  const listed = await call('wf_list');
  assert.equal(listed.ok, true);
  assert.match(listed.text, /^草稿 notes · rev 1/);
  assert.match(listed.text, /steps\/work\.md/);
  assert.match((await call('wf_list', { path: 'builtin' })).text, /develop/);
  assert.match((await call('wf_list', { path: '_shared/steps' })).text, /plan\.md/);
  assert.equal((await call('wf_read', { path: '_shared/steps/plan.md' })).text, '---\nname: plan\ndescription: shared plan\n---\nShared plan.\n');
  assert.equal((await call('wf_read', { path: 'builtin/develop/README.md' })).text, '# develop\n');
  assert.match((await call('wf_read', { path: 'workflow.yaml' })).text, new RegExp(`^contract: ${ContractVersion}\n`));
  for (const path of ['builtin/../../../etc/passwd', '_shared/../../../etc/passwd', '../draft.json', '/etc/passwd', 'builtin/develop/../../_authoring/../../../x']) {
    const refused = await call('wf_read', { path });
    assert.equal(refused.ok, false, path);
  }
  // Reading pages long files by offset.
  await call('wf_apply_patch', { base_rev: 1, note: 'long', files: [{ path: 'fragments/long.md', op: 'create', text: '长'.repeat(5000) }] });
  const first = await call('wf_read', { path: 'fragments/long.md' });
  const offset = Number(/offset=(\d+)/.exec(first.text)?.[1]);
  assert.ok(offset > 0 && offset < 5000);
  const rest = await call('wf_read', { path: 'fragments/long.md', offset });
  assert.equal(rest.text, '长'.repeat(5000 - offset));

  const ok = await call('wf_apply_patch', { base_rev: 2, note: 'readme', files: [{ path: 'README.md', op: 'replace', text: '# n\n' }] });
  assert.equal(ok.ok, true);
  assert.match(ok.text, /^rev 2 → 3 ✓/);
  assert.deepEqual(ok.details, { kind: 'workflow-patch', draftId: id, accepted: true, rev: 3, findings: [{ code: 'WFL-164', file: 'workflow.yaml',
    message: 'the lane requires acceptance and has no test scenario (tests/<name>.yaml): no criterion\'s carrier was judged', severity: 'warning', rule: 'S6' }] });
  assert.deepEqual(f.frames.at(-1), { type: 'workflow-draft', draftId: id, workspace: f.ws, lane: 'notes', change: 'rev', head: 3, author: 'ai' });
  const rejected = await call('wf_apply_patch', { base_rev: 3, note: 'x', files: [{ path: 'workflow.yaml', op: 'edit', edits: [{ oldText: `contract: ${ContractVersion}`, newText: `contract: ${ContractVersion + 1}` }] }] });
  assert.match(rejected.text, /^被拒（rev 仍为 3）：1 个错误\nWFC-101 workflow\.yaml:1 contract — the lane targets contract 3/);
  assert.equal(rejected.details.accepted, false);
  assert.match((await call('wf_apply_patch', { base_rev: 1, files: [{ path: 'README.md', op: 'replace', text: 'z' }] })).text, /^冲突：草稿已是 rev 3/);
  const test1 = await call('wf_test_upsert', { base_rev: 3, name: 'green', yaml: scenario('green') });
  assert.match(test1.text, /^rev 3 → 4 ✓/);
  assert.equal((await call('wf_test_upsert', { base_rev: 4, name: '../x', yaml: 'x' })).ok, false);
  assert.match((await call('wf_validate')).text, /^rev 4：校验通过/);
  const sim = await call('wf_simulate', {});
  assert.match(sim.text, /^rev 4：模拟 2 个场景，全部通过/);
  assert.match(sim.text, /green · ok · completed · work/);
  assert.equal((await call('wf_nope')).ok, false);
  assert.equal(JSON.parse(await f.workflows.call(id, 'not json')).ok, false);
  assert.equal(JSON.parse(await f.workflows.call('0123456789abcdef', JSON.stringify({ tool: 'wf_list', args: {} }))).ok, false);
});

test('the author adapter starts Pi with only the wf_* tools, the authoring skill in its system prompt and the draft as its directory', async t => {
  const f = await fixture(t);
  const id = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  const starts: RuntimeInput[] = [];
  const pi: Adapter = {
    available: async () => true,
    catalog: async () => null,
    accessCapability: async () => ({ refusal: () => undefined }),
    async start(input) { starts.push(input); return { prompt: async () => {}, abort: async () => {}, close() {} }; },
  };
  f.sessions.list.set('11111111-1111-4111-8111-111111111111', id);
  const adapter = f.workflows.adapter(pi);
  assert.equal(adapter.accessCapability, undefined);
  await adapter.start({ id: '11111111-1111-4111-8111-111111111111', cwd: f.ws, stateDir: join(f.root, 'runtime'), access: presets.ask,
    onEvent() {}, onExit() {} });
  const input = starts[0];
  assert.equal(input.access, undefined);
  const hosted = input.hosted!;
  assert.deepEqual(hosted.tools, authorTools);
  assert.deepEqual([...authorTools], ['wf_list', 'wf_read', 'wf_apply_patch', 'wf_validate', 'wf_simulate', 'wf_test_upsert']);
  assert.equal(hosted.bridge, authorBridge);
  assert.equal(hosted.id, 'workflow-author');
  assert.equal(hosted.cwd, join(f.state, 'workflows', 'drafts', id));
  assert.equal(hosted.extension, extension);
  assert.ok((await stat(hosted.extension)).isFile());
  assert.match(hosted.nonce, /^[0-9a-f-]{36}$/);
  assert.deepEqual(hosted.env, { PF_WORKFLOW_AUTHOR_NONCE: hosted.nonce });
  const prompt = await readFile(hosted.systemPrompt, 'utf8');
  assert.match(prompt, /AUTHORING-SKILL-BODY/);
  assert.match(prompt, /notes/);
  assert.match(prompt, /不可信/);
  assert.equal(hosted.systemPrompt, join(f.state, 'workflows', 'author', '11111111-1111-4111-8111-111111111111.md'));
  // The launch's calls are this draft's tools.
  assert.match(JSON.parse(await hosted.call(JSON.stringify({ tool: 'wf_list', args: {} }))).text, /^草稿 notes · rev 1/);
  // A session whose draft is gone does not start.
  f.sessions.list.set('22222222-2222-4222-8222-222222222222', '0123456789abcdef');
  await assert.rejects(adapter.start({ id: '22222222-2222-4222-8222-222222222222', cwd: f.ws, stateDir: join(f.root, 'runtime'), access: undefined, onEvent() {}, onExit() {} }),
    /草稿/);
});

test('without the extension file (the station not started by src.ts) no author session starts', async t => {
  const f = await fixture(t, { extension: undefined });
  const id = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  f.sessions.list.set('33333333-3333-4333-8333-333333333333', id);
  let started = false;
  const pi: Adapter = { available: async () => true, async start() { started = true; return { prompt: async () => {}, abort: async () => {}, close() {} }; } };
  await assert.rejects(f.workflows.adapter(pi).start({ id: '33333333-3333-4333-8333-333333333333', cwd: f.ws, stateDir: join(f.root, 'runtime'), access: undefined,
    onEvent() {}, onExit() {} }), /工作流编辑扩展/);
  assert.equal(started, false);
});

test('the workflow-author extension registers exactly the wf_* tools and asks the host through the bridge', async () => {
  const { default: extension } = await import('../pi-extensions/workflow-author/index.ts');
  const tools = new Map<string, { execute: Function; parameters: Data }>();
  const notified: string[] = [];
  const handlers = new Map<string, Function>();
  const saved = process.env.PF_WORKFLOW_AUTHOR_NONCE;
  process.env.PF_WORKFLOW_AUTHOR_NONCE = 'nonce-1';
  try {
    extension({
      registerTool(tool: { name: string; execute: Function; parameters: Data }) { tools.set(tool.name, tool); },
      getActiveTools: () => [...tools.keys()],
      on(event: string, handler: Function) { handlers.set(event, handler); },
    });
  } finally {
    if (saved === undefined) delete process.env.PF_WORKFLOW_AUTHOR_NONCE;
    else process.env.PF_WORKFLOW_AUTHOR_NONCE = saved;
  }
  assert.deepEqual([...tools.keys()], [...authorTools]);
  handlers.get('session_start')!({}, { ui: { notify: (text: string) => notified.push(text) } });
  assert.deepEqual(JSON.parse(notified[0]), { polyforgeExtension: 'workflow-author', nonce: 'nonce-1', tools: [...authorTools] });
  const asked: unknown[] = [];
  const ctx = { ui: { input: async (title: string, placeholder: string, options: Data) => {
    asked.push([title, JSON.parse(placeholder), Boolean(options.signal)]);
    return JSON.stringify({ ok: true, text: 'rev 1 → 2 ✓', details: { kind: 'workflow-patch', accepted: true } });
  } } };
  const signal = new AbortController().signal;
  const result = await tools.get('wf_apply_patch')!.execute('call-1', { base_rev: 1, files: [], note: 'n' }, signal, undefined, ctx);
  assert.deepEqual(asked, [[authorBridge, { tool: 'wf_apply_patch', args: { base_rev: 1, files: [], note: 'n' } }, true]]);
  assert.deepEqual(result, { content: [{ type: 'text', text: 'rev 1 → 2 ✓' }], details: { kind: 'workflow-patch', accepted: true } });
  const failing = { ui: { input: async () => JSON.stringify({ ok: false, error: '路径不在草稿内。' }) } };
  await assert.rejects(tools.get('wf_read')!.execute('call-2', { path: '../x' }, signal, undefined, failing), /路径不在草稿内/);
  const silent = { ui: { input: async () => undefined } };
  await assert.rejects(tools.get('wf_list')!.execute('call-3', {}, signal, undefined, silent), /did not answer/);
  assert.throws(() => extension({ registerTool() {}, getActiveTools: () => [], on() {} }), /launch configuration/);
});

/**
 * A public AIHub's market over loopback HTTP: its anonymous routes as AIHub answers them (open, or closed by its admin),
 * serving `lanes` (name → versions of files) published by Pub; `tamper` serves a version's archive with other bytes.
 */
async function fakeMarket(t: TestContext, lanes: Record<string, Record<string, string>[]>, contracts: Record<string, number[]> = {}) {
  const { createServer } = await import('node:http');
  const { encodeWorkflowArchive, workflowArchiveHash } = await import('@polyforge/pf-core/aihub');
  const state = { open: true, tamper: false, seen: [] as string[] };
  const versions = Object.entries(lanes).map(([name, all]) => ({ name, all: all.map((files, i) => {
    const archive = encodeWorkflowArchive(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) })));
    return { archive, meta: { name, version: i + 1, content_hash: workflowArchiveHash(archive), contract: contracts[name]?.[i] ?? 1, size: archive.length, published_at: '2026-12-07T00:00:00Z' } };
  }) }));
  const view = (lane: (typeof versions)[number], full: boolean) => ({ name: lane.name, publisher_name: 'Pub', created_at: '2026-12-07T00:00:00Z',
    latest_version: lane.all.length, latest: lane.all.at(-1)!.meta, ...full ? { versions: lane.all.map(v => v.meta) } : {} });
  const server = createServer((req, res) => {
    state.seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? '-'}`);
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const path = req.url ?? '';
    if (path === '/api/v1/market') return send(200, { open: state.open });
    if (!state.open) return send(404, { code: 'CORE-404', detail: 'closed', extra: { reason: 'MARKET_CLOSED' } });
    if (path === '/api/v1/market/workflows') return send(200, { workflows: versions.map(lane => view(lane, false)) });
    const lane = versions.find(row => path === `/api/v1/market/workflows/${row.name}`);
    if (lane) return send(200, view(lane, true));
    for (const row of versions) for (const v of row.all) {
      if (path === `/api/v1/market/archives/${v.meta.content_hash.slice(7)}`) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return res.end(state.tamper ? Buffer.concat([v.archive, Buffer.from('x')]) : v.archive);
      }
    }
    send(404, { code: 'CORE-404', detail: 'not found' });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  return { url, state };
}

test('工作流市场 lists the mapped AIHub\'s lanes and the public market\'s; a market lane is copied after its review and installed for every project', async t => {
  const f = await fixture(t);
  const tidy = { 'workflow.yaml': yaml('tidy'), 'steps/work.md': definition('work', 'Tidy.'), 'scripts/tidy.py': 'print("tidy")\n' };
  tidy['steps/work.md'] += '\nRun scripts/tidy.py.\n';
  const market = await fakeMarket(t, { tidy: [tidy] });
  f.registry.seed('shared-x', notesFiles, 'usr_other');
  // The setting: the product's default until the host names another market, or none.
  assert.deepEqual((await f.served.raw('/api/workflow-market/settings')).body.url, 'https://aihub.polyforge.silgrid.ai');
  const set = (url: string | null, headers: Record<string, string> = { origin }) => f.served.raw('/api/workflow-market/settings', { method: 'PUT', headers, body: { url } });
  assert.equal((await set(market.url, {})).status, 403);
  assert.equal((await set('ftp://example.invalid')).status, 400);
  assert.deepEqual((await set(market.url)).body, { url: market.url, defaultUrl: 'https://aihub.polyforge.silgrid.ai', encrypted: false });

  const view = async () => (await f.served.raw(f.q('/api/workflow-market'))).body;
  let body = await view();
  assert.deepEqual(body.hubs.map((hub: Data) => [hub.profile, (hub.rows as Data[]).map(row => [row.name, row.installed])]), [['cell-a', [['shared-x', null]]]]);
  assert.deepEqual([body.public.url, body.public.encrypted, body.public.state, body.public.sameAs], [market.url, false, 'ok', null]);
  assert.deepEqual(body.public.rows.map((row: Data) => [row.name, row.publisher, row.latest, row.copies]), [['tidy', 'Pub', 1, []]]);
  assert.ok(market.state.seen.every(line => line.endsWith(' -')), 'the market is read with no key');

  // The review of the copy: the content hash, the script with its sha256, the derivation record; install with v1.
  const q = `/api/workflow-market/copy?profile=cell-a&url=${encodeURIComponent(market.url)}&name=tidy`;
  const preview = await f.served.raw(f.q(q));
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual([preview.body.ok, preview.body.install, preview.body.base, preview.body.encrypted, preview.body.as], [true, true, 0, false, 'tidy']);
  assert.equal(preview.body.contentHash, preview.body.source.content_hash, 'copied under its own name: the very archive');
  assert.equal(preview.body.derivedFrom, `market:${market.url}/tidy@v1#${preview.body.source.content_hash}`);
  assert.deepEqual(preview.body.review.map((item: Data) => [item.kind, item.path, item.sha256]), [['script', 'scripts/tidy.py', sha('print("tidy")\n')]]);
  const copy = (input: Record<string, unknown>, headers: Record<string, string> = { origin }) => f.served.raw('/api/workflow-market/copy', { method: 'POST', headers,
    body: { workspace: f.ws, profile: 'cell-a', url: market.url, name: 'tidy', contentHash: preview.body.contentHash, reviewHash: preview.body.reviewHash, ...input } });
  assert.equal((await copy({}, {})).status, 403);
  assert.equal((await copy({ reviewHash: sha('[]') })).body.code, 'stale-preview');
  assert.equal((await copy({ url: 'http://elsewhere.invalid' })).body.code, 'market-changed', 'only the market the setting names is read');
  const done = await copy({});
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.name, done.body.version, done.body.derivedFrom], ['tidy', 1, preview.body.derivedFrom]);
  assert.deepEqual([f.registry.workflows.get('tidy')!.derived_from, f.registry.installs.get('tidy')?.version], [preview.body.derivedFrom, 1]);
  body = await view();
  assert.deepEqual(body.public.rows[0].copies, [{ profile: 'cell-a', name: 'tidy', installed: 1 }]);
  assert.deepEqual(body.hubs[0].rows.map((row: Data) => [row.name, row.installed]), [['shared-x', null], ['tidy', 1]]);

  // Copied again under the same name: taken; under another name it reviews clean.
  const again = await f.served.raw(f.q(q));
  assert.equal(again.body.ok, false);
  const renamed = await f.served.raw(f.q(`${q}&as=tidy-2`));
  assert.deepEqual([renamed.body.ok, renamed.body.name], [true, 'tidy-2']);

  // An archive that is not what its version names is refused; a closed market says so; no setting, no public market.
  market.state.tamper = true;
  const tampered = await f.served.raw(f.q(`${q}&as=tidy-3`));
  assert.ok((tampered.status ?? 0) >= 400 && /hashes to/.test(String(tampered.body.error)), JSON.stringify(tampered.body));
  market.state.open = false;
  body = await view();
  assert.deepEqual([body.public.state, body.public.issue, body.public.rows], ['closed', '这个 AIHub 没有开放工作流市场。', []]);
  await set(null);
  assert.deepEqual((await view()).public, { url: null });
});

test('工作流市场 takes the version this host\'s official set names, marks it 官方 and asks no item-by-item review; a lane no version of which runs here says why', async t => {
  const f = await fixture(t);
  const tidy = { 'workflow.yaml': yaml('tidy'), 'steps/work.md': definition('work', 'Tidy.\nRun scripts/tidy.py.'), 'scripts/tidy.py': 'print("tidy")\n' };
  const tidy2 = { ...tidy, 'scripts/tidy.py': 'print("tidy 2")\n' };
  const market = await fakeMarket(t, { tidy: [tidy, tidy2], ahead: [{ 'workflow.yaml': yaml('ahead'), 'steps/work.md': definition('work', 'A.') }] },
    { tidy: [ContractVersion, ContractVersion], ahead: [ContractVersion + 1] });
  await f.served.raw('/api/workflow-market/settings', { method: 'PUT', headers: { origin }, body: { url: market.url } });
  const { encodeWorkflowArchive, workflowArchiveHash } = await import('@polyforge/pf-core/aihub');
  const official = workflowArchiveHash(encodeWorkflowArchive(Object.entries(tidy).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))));
  await writeFile(join(f.builtin, '_official.json'), JSON.stringify({ version: 1, release: '0.3.0-rc.3', lanes: [{ name: 'tidy', kind: 'lane', hash: official, contract: ContractVersion }], history: [] }));

  const body = (await f.served.raw(f.q('/api/workflow-market'))).body;
  const rows = Object.fromEntries((body.public.rows as Data[]).map(row => [row.name, row]));
  assert.deepEqual([rows.tidy!.version, rows.tidy!.latest, rows.tidy!.newer, rows.tidy!.contentHash, rows.tidy!.official], [1, 2, 2, official, { name: 'tidy', release: '0.3.0-rc.3' }]);
  assert.deepEqual([rows.ahead!.version, rows.ahead!.official, rows.ahead!.unavailable], [0, null, `最新 v1 需要契约 ${ContractVersion + 1}，本主机支持 ${ContractVersion - 1}–${ContractVersion}，请升级主机。`]);

  const q = `/api/workflow-market/copy?profile=cell-a&url=${encodeURIComponent(market.url)}&name=tidy&version=1`;
  const preview = await f.served.raw(f.q(q));
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual([preview.body.ok, preview.body.contentHash, preview.body.official], [true, official, { name: 'tidy', release: '0.3.0-rc.3' }]);
  // under another name the copy is another content: a third party's, reviewed item by item
  assert.equal((await f.served.raw(f.q(`${q}&as=tidy-mine`))).body.official, null);
  assert.equal((await f.served.raw(f.q(`/api/workflow-market/copy?profile=cell-a&url=${encodeURIComponent(market.url)}&name=tidy&version=2`))).body.official, null);
  const refused = await f.served.raw(f.q(`/api/workflow-market/copy?profile=cell-a&url=${encodeURIComponent(market.url)}&name=ahead`));
  assert.ok((refused.status ?? 0) >= 400 && /declares workflow contract/.test(String(refused.body.error)), JSON.stringify(refused.body));
  const done = await f.served.raw('/api/workflow-market/copy', { method: 'POST', headers: { origin },
    body: { workspace: f.ws, profile: 'cell-a', url: market.url, name: 'tidy', version: 1, contentHash: preview.body.contentHash, reviewHash: preview.body.reviewHash } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.contentHash, official, 'the copy keeps the official hash');
});

test('初始化车道 reads what each mapped AIHub lacks of the official lanes, then copies them from the market and installs them for every project', async t => {
  const f = await fixture(t);
  const tidy = { 'workflow.yaml': yaml('tidy'), 'steps/work.md': definition('work', 'Tidy.') };
  const market = await fakeMarket(t, { tidy: [tidy] }, { tidy: [ContractVersion] });
  await f.served.raw('/api/workflow-market/settings', { method: 'PUT', headers: { origin }, body: { url: market.url } });
  const { encodeWorkflowArchive, workflowArchiveHash } = await import('@polyforge/pf-core/aihub');
  const official = workflowArchiveHash(encodeWorkflowArchive(Object.entries(tidy).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))));
  await writeFile(join(f.builtin, '_official.json'), JSON.stringify({ version: 1, release: '0.3.0-rc.3', lanes: [{ name: 'tidy', kind: 'lane', hash: official, contract: ContractVersion }], history: [] }));

  let status = await f.served.raw('/api/workflow-market/init');
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.deepEqual([status.body.needed, status.body.cells], [true, [{ profile: 'cell-a', lanes: [{ name: 'tidy', state: 'missing', version: 0, reason: '' }] }]]);
  assert.equal(f.registry.workflows.has('tidy'), false, 'a read copies nothing');
  assert.equal((await f.served.raw('/api/workflow-market/init', { method: 'POST', headers: {}, body: {} })).status, 403);
  const done = await f.served.raw('/api/workflow-market/init', { method: 'POST', headers: { origin }, body: {} });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.needed, done.body.cells[0].lanes.map((row: Data) => [row.name, row.state, row.version])], [false, [['tidy', 'copied', 1]]]);
  assert.deepEqual([f.registry.installs.get('tidy')?.version], [1]);
  status = await f.served.raw('/api/workflow-market/init');
  assert.deepEqual([status.body.needed, status.body.cells[0].lanes[0].state], [false, 'present']);
  await f.served.raw('/api/workflow-market/settings', { method: 'PUT', headers: { origin }, body: { url: null } });
  status = await f.served.raw('/api/workflow-market/init');
  assert.match(String(status.body.cells[0].issue), /工作流市场已在设置里关闭/);
});

test('工作流市场 names, per mapped AIHub, whether its own market is open and whether the page key is its admin; an admin opens and closes it', { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  await f.served.raw('/api/workflow-market/settings', { method: 'PUT', headers: { origin }, body: { url: null } });
  const hub = async () => (await f.served.raw(f.q('/api/workflow-market'))).body.hubs[0] as Data;
  assert.deepEqual([(await hub()).admin, (await hub()).market], [false, false]);
  const set = (open: unknown, headers: Record<string, string> = { origin }, profile = 'cell-a') =>
    f.served.raw('/api/workflow-market', { method: 'PUT', headers, body: { workspace: f.ws, profile, open } });
  // Not an admin: AIHub refuses, the market stays closed.
  const refused = await set(true);
  assert.deepEqual([refused.status, refused.body.code, refused.body.outcome], [403, 'AUTH-403', 'refused'], JSON.stringify(refused.body));
  assert.equal(f.registry.market, false);
  f.registry.me = { ...f.registry.me, role: 'admin' };
  assert.equal((await set(true, {})).status, 403, 'a write needs the page origin');
  assert.equal((await set('yes')).status, 400);
  assert.equal((await set(true, { origin }, 'cell-z')).status, 404, 'only an AIHub the workspace maps');
  const opened = await set(true);
  assert.deepEqual([opened.status, opened.body], [200, { ok: true, profile: 'cell-a', open: true }], JSON.stringify(opened.body));
  assert.deepEqual([(await hub()).admin, (await hub()).market, f.registry.market], [true, true, true]);
  assert.ok(f.frames.some(frame => frame.type === 'workflows' && frame.change === 'market' && frame.profile === 'cell-a'));
  assert.deepEqual((await set(false)).body, { ok: true, profile: 'cell-a', open: false });
  assert.equal((await hub()).market, false);
  // An AIHub without the market: its state is unknown, a switch is refused as absent.
  f.registry.absent = true;
  assert.equal((await hub()).market, null);
  assert.equal((await set(true)).status, 501);
});
