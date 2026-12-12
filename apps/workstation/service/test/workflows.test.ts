// carries: apps/workstation/service/workflows.ts packages/session/src/pi-extensions/workflow-author/index.ts apps/workstation/service/test/station-fake.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { presets } from '../../../../packages/session/src/access/index.ts';
import { buildOfficialSet, ContractVersion, OfficialFile, syncInstalled } from '@polyforge/pf-core/workflow';
import type { Adapter, RuntimeInput } from '../../../../packages/session/src/adapters/types.ts';
import type { Data } from '../http.ts';
import { authorBridge, authorTools, createWorkflows } from '../workflows.ts';
import { serveRoute, stubScope } from './data-routes.ts';
import { fakeStation, ok } from './station-fake.ts';

const origin = 'https://station.test';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const extension = fileURLToPath(new URL('../../../../packages/session/src/pi-extensions/workflow-author/index.ts', import.meta.url));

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
 * A host with one registered workspace `ws` (and an unregistered `other`), a lane root holding `develop`, `_shared` and
 * `_authoring`, and the workflows route served alone over the in-process station (test/station-fake.ts): pf's own
 * workflows validate, check, show and simulate judge the lanes, the station's status names the lane root, and the Cell
 * `cell-a` maps ws to the project `app`. The Host's [step_tiers] default row gives every step a model. `custom` is a
 * local lane of ws written by hand. By default the lane root is a development checkout the page never writes;
 * `installed` makes it a host's installed tree synced from a Bundle's factory lanes (`factory`), as a host runs.
 */
async function fixture(t: TestContext, options: { queue?: Record<string, unknown[]>; extension?: string; installed?: boolean } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-workflows-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ws = join(root, 'ws');
  const other = join(root, 'other');
  const state = join(root, 'state');
  const factory = join(root, 'release', 'workflows');
  const builtin = options.installed ? join(root, 'data', 'workflows') : factory;
  for (const dir of [ws, other, state]) await mkdir(dir);
  const station = fakeStation({ root: join(root, 'station'), cells: { default: { toml: '[step_tiers]\ndefault = ["pi:fixture/swift"]' },
    'cell-a': { server: 'http://cell-a.hub.invalid:1', workspaces: { [ws]: ['app'] } } } });
  station.route('GET', '/status', ok({ version: 'dev', daemon_id: 'fake-station', workflows_dir: builtin, queue: {}, jobs: [] }));
  station.hub('GET', '/api/v1/work-items/summary', req => {
    const items = options.queue?.[`${req.profile}/${req.query.get('project')}/${req.query.get('status')}`] ?? [];
    return ok({ items, next_cursor: '', total: items.length });
  });
  await lane(join(factory, 'develop'), { 'workflow.yaml': yaml('develop', '  - id: review\n    skill: lint\n    budget: { wall_minutes: 30 }\n').replace('id: work', 'id: plan'),
    'README.md': '# develop\n', 'fragments/notes.md': 'notes\n', 'assets/logo.png': 'binary?' });
  await lane(join(factory, '_shared'), { 'steps/plan.md': '---\nname: plan\ndescription: shared plan\n---\nShared plan.\n',
    'steps/review.md': '---\nname: review\ndescription: r\n---\nReview.\n', 'skills/lint.md': '---\nname: lint\ndescription: lint\ncommands: []\n---\nLint.\n' });
  await lane(join(factory, '_authoring'), { 'SKILL.md': '---\nname: workflow-authoring\n---\nAUTHORING-SKILL-BODY\n' });
  await lane(join(ws, '.polyforge', 'workflows', 'custom'), { 'workflow.yaml': yaml('custom'), 'steps/work.md': definition('work', 'Custom.') });
  if (options.installed) {
    await writeFile(join(factory, OfficialFile), JSON.stringify(buildOfficialSet(factory, 'v0.3.0-test')));
    syncInstalled(factory, builtin);
  }
  const frames: Data[] = [];
  const sessions = { list: new Map<string, string>(), busy: new Set<string>(), dropped: [] as string[] };
  const { scope } = stubScope([{ workspace: ws, profile: 'cell-a', project: 'app' }], [ws]);
  const workflows = createWorkflows({ state, pf: station.pf, extension: 'extension' in options ? options.extension : extension, factory,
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
  return { root, ws, other, state, builtin, factory, station, frames, sessions, workflows, served, q, create };
}

test('the list names the installed and local lanes of a workspace with their validate verdicts and drafts', async t => {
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
  // A development checkout: no installed states, and the page writes none of its lanes.
  assert.equal(list.body.writable, false);
  assert.equal('state' in list.body.builtin[0], false);
  for (const gone of ['hubs', 'migration']) assert.equal(gone in list.body, false, gone);
  assert.deepEqual(list.body.places, [{ profile: 'cell-a', project: 'app' }]);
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

test('a draft is a mirror-layout lane whose rev 1 is its source; an installed lane\'s name edits that lane only from itself', async t => {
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

  // Copying an installed lane renames it, keeps only the authoring layout and records what it left out.
  const copy = await f.create({ name: 'my-develop', from: { source: 'builtin', lane: 'develop' } });
  assert.equal(copy.status, 201, JSON.stringify(copy.body));
  assert.deepEqual(copy.body.skipped, ['assets/logo.png']);
  assert.match(copy.body.rev.files.find((file: Data) => file.path === 'workflow.yaml').text, /^name: my-develop$/m);
  assert.deepEqual([copy.body.draft.base, copy.body.draft.editing], [{ source: 'builtin', lane: 'develop' }, false]);
  // Started from itself, a draft named like an installed lane edits it (a save replaces it); its rev passes despite
  // the installed lane of its name, which a save replaces rather than shadows.
  const edit = await f.create({ name: 'develop', from: { source: 'builtin', lane: 'develop' } });
  assert.equal(edit.status, 201, JSON.stringify(edit.body));
  assert.deepEqual([edit.body.draft.editing, edit.body.rev.ok], [true, true], JSON.stringify(edit.body.rev.findings));
  assert.deepEqual(edit.body.rev.findings.filter((item: Data) => item.code === 'WFC-122'), []);

  // A local lane copies under its own name too.
  const local = await f.create({ name: 'custom', from: { source: 'workspace', lane: 'custom' } });
  assert.equal(local.status, 201, JSON.stringify(local.body));
  assert.deepEqual([local.body.draft.editing, local.body.draft.base], [false, { source: 'workspace', lane: 'custom' }]);
  assert.equal((await f.create({ name: 'custom', from: { source: 'blank' } })).status, 201);

  assert.equal((await f.create({ name: 'develop', from: { source: 'blank' } })).body.code, 'name-builtin');
  assert.equal((await f.create({ name: 'develop', from: { source: 'workspace', lane: 'custom' } })).body.code, 'name-builtin');
  assert.equal((await f.create({ name: 'x', from: { source: 'public', profile: 'cell-a', name: 'custom' } })).status, 400);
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

/** The save review of a draft's rev and the POST that saves exactly it (`input` overrides what is sent). */
async function saveDraft(f: Awaited<ReturnType<typeof fixture>>, id: string, rev?: number, input: Record<string, unknown> = {}) {
  const preview = await f.served.raw(`/api/workflow-drafts/${id}/save${rev ? `?rev=${rev}` : ''}`);
  const done = await f.served.raw(`/api/workflow-drafts/${id}/save`, { method: 'POST', headers: { origin }, body: { rev: preview.body.rev,
    contentHash: preview.body.contentHash, reviewHash: preview.body.reviewHash, ...input } });
  return { preview, done };
}

test('saving puts a reviewed rev in place as an installed lane: a new name is the owner\'s own, an edited factory lane reads modified', async t => {
  const f = await fixture(t, { installed: true });
  const notes = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  const script = { path: 'scripts/check.py', op: 'create', text: 'print("ok")\n' };
  const patched = await f.served.raw(`/api/workflow-drafts/${notes}/patch`, { method: 'POST', body: { baseRev: 1, files: [script] } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  const { preview, done } = await saveDraft(f, notes);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual([preview.body.rev, preview.body.exists, preview.body.origin, preview.body.ok], [2, false, 'user', true]);
  // The review lists the script with its full text; the diff is against nothing installed yet.
  assert.deepEqual(preview.body.review.filter((item: Data) => item.kind === 'script').map((item: Data) => [item.path, item.text]),
    [['scripts/check.py', 'print("ok")\n']]);
  assert.deepEqual(preview.body.diff.map((file: Data) => file.status), ['added', 'added', 'added', 'added']);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.rev, done.body.state], [2, 'user']);
  assert.equal(await readFile(join(f.builtin, 'notes', 'scripts', 'check.py'), 'utf8'), 'print("ok")\n');
  // The draft's record was replaced whole, leaving no temporary file beside it.
  const draftDir = join(f.state, 'workflows', 'drafts', notes);
  assert.deepEqual((await readdir(draftDir)).sort(), ['draft.json', 'rev']);
  assert.deepEqual(JSON.parse(await readFile(join(draftDir, 'draft.json'), 'utf8')).saved?.rev, 2);
  const list = (await f.served.raw(f.q('/api/workflows'))).body;
  assert.equal(list.writable, true);
  assert.deepEqual(list.builtin.map((row: Data) => [row.name, row.origin, row.state]), [['develop', 'factory', 'factory'], ['notes', 'user', 'user']]);
  assert.deepEqual(list.drafts.map((row: Data) => [row.lane, row.matchesSaved, row.saved]), [['notes', true, { rev: 2 }]]);
  assert.deepEqual(f.frames.filter(frame => frame.type === 'workflows').at(-1), { type: 'workflows', workspace: f.ws, lane: 'notes', change: 'saved' });

  // Editing the factory lane: saved over it, it stays a factory lane whose state reads modified.
  const edit = (await f.create({ name: 'develop', from: { source: 'builtin', lane: 'develop' } })).body.draft.id;
  assert.equal((await f.served.raw(`/api/workflow-drafts/${edit}/patch`, { method: 'POST', body: { baseRev: 1,
    files: [{ path: 'README.md', op: 'replace', text: '# develop, edited\n' }] } })).status, 200);
  const saved = await saveDraft(f, edit);
  assert.deepEqual([saved.preview.body.exists, saved.preview.body.origin, saved.preview.body.state], [true, 'factory', 'factory']);
  assert.deepEqual(saved.preview.body.diff.map((file: Data) => [file.path, file.status]), [['README.md', 'modified']]);
  assert.equal(saved.done.status, 200, JSON.stringify(saved.done.body));
  assert.equal(saved.done.body.state, 'modified');
  assert.equal(await readFile(join(f.builtin, 'develop', 'README.md'), 'utf8'), '# develop, edited\n');
});

test('a save whose content or review changed after the preview, or whose rev fails, writes nothing; a dev checkout is never written', async t => {
  const f = await fixture(t, { installed: true });
  const id = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  const stale = await saveDraft(f, id, undefined, { reviewHash: 'x' });
  assert.equal(stale.done.status, 409);
  assert.equal(stale.done.body.code, 'stale-preview');
  assert.equal(stale.done.body.preview.reviewHash, stale.preview.body.reviewHash);
  assert.equal(await stat(join(f.builtin, 'notes')).catch(() => null), null);
  const noOrigin = await f.served.raw(`/api/workflow-drafts/${id}/save`, { method: 'POST', body: { rev: 1 } });
  assert.equal(noOrigin.status, 403);
  // a rev that does not pass (written by force, as an import is)
  const mirror = join(f.state, 'workflows', 'drafts', id, 'rev', '1', 'meta.json');
  const meta = JSON.parse(await readFile(mirror, 'utf8'));
  await writeFile(mirror, JSON.stringify({ ...meta, ok: false }));
  const failed = await saveDraft(f, id);
  assert.equal(failed.done.status, 409);
  assert.equal(failed.done.body.code, 'checks-failed');

  const dev = await fixture(t);
  const devId = (await dev.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  const refused = await dev.served.raw(`/api/workflow-drafts/${devId}/save`);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'not-installed');
  for (const [method, path] of [['POST', '/api/workflows/develop/factory'], ['POST', '/api/workflows/develop/keep'], ['DELETE', '/api/workflows/develop']]) {
    const answer = await dev.served.raw(dev.q(path), { method, headers: { origin } });
    assert.equal(answer.status, 409, `${method} ${path}`);
    assert.equal(answer.body.code, 'not-installed');
  }
  assert.equal(await readFile(join(dev.builtin, 'develop', 'README.md'), 'utf8'), '# develop\n');
});

test('a factory lane is restored or kept, never removed; the owner\'s own lane is removed', async t => {
  const f = await fixture(t, { installed: true });
  await writeFile(join(f.builtin, 'develop', 'README.md'), '# mine\n');
  const diff = await f.served.raw(f.q('/api/workflows/develop/factory'));
  assert.equal(diff.status, 200, JSON.stringify(diff.body));
  assert.equal(diff.body.state, 'modified');
  assert.deepEqual(diff.body.diff.map((file: Data) => [file.path, file.status]), [['README.md', 'modified']]);
  const removed = await f.served.raw(f.q('/api/workflows/develop'), { method: 'DELETE', headers: { origin } });
  assert.equal(removed.status, 409);
  assert.equal(removed.body.code, 'factory-lane');
  const restored = await f.served.raw(f.q('/api/workflows/develop/factory'), { method: 'POST', headers: { origin } });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual(restored.body, { ok: true, lane: 'develop', state: 'factory' });
  assert.equal(await readFile(join(f.builtin, 'develop', 'README.md'), 'utf8'), '# develop\n');
  const kept = await f.served.raw(f.q('/api/workflows/develop/keep'), { method: 'POST', headers: { origin } });
  assert.equal(kept.status, 200, JSON.stringify(kept.body));

  const id = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  assert.equal((await saveDraft(f, id)).done.status, 200);
  assert.equal((await f.served.raw(f.q('/api/workflows/notes/factory'), { method: 'POST', headers: { origin } })).body.code, 'not-factory');
  const gone = await f.served.raw(f.q('/api/workflows/notes'), { method: 'DELETE', headers: { origin } });
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.deepEqual(gone.body, { ok: true, lane: 'notes', state: null });
  assert.equal(await stat(join(f.builtin, 'notes')).catch(() => null), null);
  assert.equal((await f.served.raw(f.q('/api/workflows/notes'), { method: 'DELETE', headers: { origin } })).status, 404);
  assert.equal((await f.served.raw(f.q('/api/workflows/develop/factory'), { method: 'POST' })).status, 403);
});

test('no AIHub workflow route is left on the page: public workflows, installs, the market, confirmations, migrations, publish', async t => {
  const f = await fixture(t);
  const id = (await f.create({ name: 'notes', from: { source: 'blank' } })).body.draft.id;
  for (const path of ['/api/public-workflows/notes?profile=cell-a', '/api/workflow-installs?profile=cell-a', '/api/workflow-installs/plan?profile=cell-a',
    '/api/workflow-market', '/api/workflow-market/settings', '/api/workflow-market/copy', '/api/workflow-market/init',
    '/api/workflow-confirmations?profile=cell-a', '/api/workflow-migrations?profile=cell-a', `/api/workflow-drafts/${id}/publish`]) {
    assert.equal((await f.served.raw(f.q(path))).status, 404, path);
  }
});

test('the editor never writes a workspace: the host history routes are gone and a local lane is no installed lane to remove', async t => {
  const f = await fixture(t, { installed: true });
  for (const path of ['/api/workflows/custom/history', '/api/workflows/custom/history/1', '/api/workflows/custom/delete']) {
    assert.equal((await f.served.raw(f.q(path))).status, 404, path);
  }
  assert.equal((await f.served.raw(f.q('/api/workflows/custom'), { method: 'DELETE', headers: { origin } })).status, 404);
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

test('the diff route compares two revs, or a rev with the rev the draft saved last', async t => {
  const f = await fixture(t, { installed: true });
  const id = (await f.create({ name: 'custom', from: { source: 'workspace', lane: 'custom' } })).body.draft.id;
  // Not saved yet: the last save is nothing.
  assert.deepEqual((await f.served.raw(`/api/workflow-drafts/${id}/diff`)).body.files.map((file: Data) => [file.path, file.status]),
    [['steps/work.md', 'added'], ['workflow.yaml', 'added']]);
  const first = await saveDraft(f, id);
  assert.equal(first.done.status, 200, JSON.stringify(first.done.body));
  await f.served.raw(`/api/workflow-drafts/${id}/patch`, { method: 'POST', body: { baseRev: 1,
    files: [{ path: 'steps/work.md', op: 'replace', text: definition('work', 'Changed.') }, { path: 'README.md', op: 'create', text: 'r\n' }] } });
  const saved = await f.served.raw(`/api/workflow-drafts/${id}/diff`);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.from, 'saved');
  assert.equal(saved.body.to, 2);
  assert.deepEqual(saved.body.files.map((file: Data) => [file.path, file.status, file.added, file.removed]),
    [['README.md', 'added', 1, 0], ['steps/work.md', 'modified', 1, 1]]);
  assert.equal(saved.body.files[1].patch, '@@ -2,4 +2,4 @@\n name: work\n description: work step\n ---\n-Custom.\n+Changed.');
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
  const { default: extension } = await import('../../../../packages/session/src/pi-extensions/workflow-author/index.ts');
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
