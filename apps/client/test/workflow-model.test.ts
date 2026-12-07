// carries: apps/client/src/renderer/workflow-model.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onPhone } from '../src/renderer/mobile-shell.ts';
import { createDraft, installWorkflow, lane, listWorkflows, publishDraft, readPublicVersion } from '../src/renderer/workflow-client.ts';
import type { Lane, LaneStep } from '../src/renderer/workflow-client.ts';
import { accessSummary, accessText, patchOutcome, patchSummary, patchSummaryText, reviewChecklist, rewindEdges, simulationTrace, timeline } from '../src/renderer/workflow-model.ts';
import type { SimEvent, SimRun } from '../src/renderer/workflow-model.ts';

const run = (timeline: SimEvent[], extra: Partial<SimRun> = {}): SimRun => ({
  name: 'case', file: '', auto: '', ok: true, error: '', final: 'completed', steps: [], asks: 0, rewinds: 0, timeline,
  expect: null, mismatches: [], ...extra,
});

test('rewind edges come from gates with on_fail; a non-gate or a gate without a target has none', () => {
  assert.deepEqual(rewindEdges([
    { id: 'build', gate: false, on_fail: '' },
    { id: 'review', gate: true, on_fail: 'build' },
    { id: 'sync', gate: true, on_fail: '' },
    { id: 'merge', gate: false, on_fail: 'sync' },
  ]), [{ from: 'review', to: 'build' }]);
});

const gateFails: SimEvent[] = [
  { seq: 1, kind: 'step_start', step: 'draft', round: 1, resume: false },
  { seq: 2, kind: 'handoff', step: 'draft', status: 'done' },
  { seq: 3, kind: 'step_start', step: 'check', round: 1, resume: false },
  { seq: 4, kind: 'handoff', step: 'check', status: 'fail', summary: 'tests red' },
  { seq: 5, kind: 'rewind', step: 'check', target: 'draft', count: 1, max: 2, class: 'charged' },
  { seq: 6, kind: 'step_start', step: 'draft', round: 2, resume: true },
  { seq: 7, kind: 'handoff', step: 'draft', status: 'done' },
  { seq: 8, kind: 'step_start', step: 'check', round: 2, resume: false },
  { seq: 9, kind: 'ask', step: 'check', who: 'owner', why: 'Which layout?', answer: 'compact' },
  { seq: 10, kind: 'step_start', step: 'check', round: 3, resume: true },
  { seq: 11, kind: 'handoff', step: 'check', status: 'done' },
  { seq: 12, kind: 'skipped', step: 'publish', reason: 'skip' },
  { seq: 13, kind: 'wrap', step: '', status: 'completed' },
];

test('a timeline gives each dispatch a column on its step\'s lane, with what happened before the next dispatch', () => {
  const view = timeline(run(gateFails), ['draft', 'check', 'publish']);
  assert.deepEqual(view.lanes, ['draft', 'check', 'publish']);
  assert.deepEqual(view.columns.map(column => [column.step, column.round, column.resume, column.status, column.marks.map(mark => mark.kind)]), [
    ['draft', 1, false, 'done', []],
    ['check', 1, false, 'fail', ['rewind']],
    ['draft', 2, true, 'done', []],
    ['check', 2, false, undefined, ['ask']],
    ['check', 3, true, 'done', []],
    ['publish', undefined, undefined, undefined, ['skipped']],
  ]);
  assert.equal(view.final, 'completed');
  // A step the lane does not declare (an older run) still gets its own lane, after the declared ones.
  assert.deepEqual(timeline(run([{ seq: 1, kind: 'step_start', step: 'gone', round: 1 }]), ['draft']).lanes, ['draft', 'gone']);
});

test('a simulation trace names the steps it ran, where a person was asked, and the rewinds it took', () => {
  const trace = simulationTrace(run([...gateFails, { seq: 14, kind: 'protected_stop', step: 'publish', who: 'owner', why: 'confirm' },
    // A landing-lock re-entry (WFG handoff §4 D1) is no gate rewind.
    { seq: 15, kind: 'rewind', step: '', target: 'draft', count: 1, max: 2, class: 'landing', reason: 'lease lost' }]));
  assert.deepEqual([...trace.visited], ['draft', 'check']);
  assert.deepEqual([...trace.asks], ['check', 'publish']);
  assert.deepEqual(trace.rewinds, [{ from: 'check', to: 'draft' }]);
  assert.deepEqual([...trace.skipped], ['publish']);
});

test('the publish checklist shows every script in full and each high-risk key, scripts first; any item missing its text says so', () => {
  const items = reviewChecklist([
    { kind: 'key', key: 'hub.verbs', step: 'review', file: 'workflow.yaml', line: 9, path: 'steps[1](review).hub.verbs', value: 'remember' },
    { kind: 'script', path: 'scripts/lint.py', sha256: 'ab12', size: 9, referenced_by: [{ step: 'check', via: 'skill.commands' }] },
    { kind: 'key', key: 'exclusive', step: '', file: 'workflow.yaml', line: 3, path: 'exclusive', value: 'true' },
    { kind: 'script', path: 'scripts/gone.py', sha256: 'cd34', size: 3, referenced_by: [] },
    // The publish preview carries a script's text itself (WFS §2.7).
    { kind: 'script', path: 'scripts/own.py', sha256: 'ef56', size: 4, referenced_by: [{ step: 'check', via: 'definition' }], text: 'own\n' },
  ], [{ path: 'scripts/lint.py', text: 'print(1)\n' }]);
  assert.deepEqual(items.map(item => [item.id, item.kind, item.title, item.content ?? null]), [
    ['script:scripts/gone.py', 'script', 'scripts/gone.py', null],
    ['script:scripts/lint.py', 'script', 'scripts/lint.py', 'print(1)\n'],
    ['script:scripts/own.py', 'script', 'scripts/own.py', 'own\n'],
    ['key:exclusive:', 'key', 'exclusive = true', null],
    ['key:hub.verbs:review', 'key', 'review · hub.verbs = remember', null],
  ]);
  assert.equal(items[0].detail, '未被任何步骤引用');
  assert.equal(items[1].detail, '引用：check（skill.commands）');
  assert.equal(items[4].detail, 'workflow.yaml 第 9 行 · steps[1](review).hub.verbs');
});

// ---- The editor's patch cards ----

test('a patch card is for a wf_* patch the host answered: accepted moves rev N to N+1, refused keeps it; anything else keeps the regular card', () => {
  const warning = 'WFL-141 workflow.yaml:6 steps[1](review) — 回退区间重叠 [warning]';
  assert.deepEqual(patchOutcome({ name: 'wf_apply_patch', status: 'success', result: `rev 2 → 3 ✓\n${warning}` }),
    { kind: 'accepted', from: 2, to: 3, notes: [warning] });
  assert.deepEqual(patchOutcome({ name: 'wf_test_upsert', status: 'success', result: 'rev 4 → 5 ✓' }), { kind: 'accepted', from: 4, to: 5, notes: [] });
  assert.deepEqual(patchOutcome({ name: 'wf_apply_patch', status: 'success',
    result: '被拒（rev 仍为 1）：1 个错误\nWFL-190 workflow.yaml:2 epic — 自定义工作流不能是 epic 类' }),
  { kind: 'rejected', rev: 1, notes: ['WFL-190 workflow.yaml:2 epic — 自定义工作流不能是 epic 类'] });
  // A stale base, a call still running, one that failed, other tools: the regular card.
  assert.equal(patchOutcome({ name: 'wf_apply_patch', status: 'success', result: '冲突：草稿已是 rev 3，请以 base_rev=3 重新读取后再改。' }), undefined);
  assert.equal(patchOutcome({ name: 'wf_apply_patch', status: 'running' }), undefined);
  assert.equal(patchOutcome({ name: 'wf_apply_patch', status: 'error', result: 'rev 2 → 3 ✓' }), undefined);
  assert.equal(patchOutcome({ name: 'wf_validate', status: 'success', result: 'rev 2 → 3 ✓' }), undefined);
  assert.equal(patchOutcome({ name: 'edit', status: 'success', result: 'rev 2 → 3 ✓' }), undefined);
});

const laneStep = (id: string, extra: Partial<LaneStep> = {}): LaneStep => ({
  id, index: 0, gate: false, on_fail: '', waivable: false, skippable: false, rewind_only: false, protected_stop: false, human_mergeable: false,
  model_candidates: [], budget: { wall_minutes: 0, tool_minutes: 0 }, resources: { admission: '', locks: [] },
  hub: { verbs: [], attrs: [], allowed: [] }, wrap_attrs: [], definition: { file: `/d/rev/1/steps/${id}.md`, from: 'lane' }, skill: null,
  host_effective: { models: [], from: '' }, ...extra,
});
const laneOf = (steps: LaneStep[], extra: Partial<Lane> = {}): Lane => ({
  name: 'docs-flow', source: 'workspace', ok: true, errors: [], description: '', acceptance: 'required', exclusive: false, max_rewinds: 0,
  landing_lock: null, epic: false, steps: steps.map((step, index) => ({ ...step, index })), ...extra,
});
const files = (entries: Record<string, string>) => Object.entries(entries).map(([path, text]) => ({ path, text }));

test('a patch summary names the steps it added, removed or changed and which of their keys, the lane keys and the files', () => {
  const before = { show: laneOf([laneStep('build'), laneStep('review', { gate: true, on_fail: 'build' }), laneStep('lint')]),
    files: files({ 'workflow.yaml': 'a', 'steps/build.md': 'x', 'README.md': 'r', 'steps/lint.md': 'l' }) };
  const after = {
    // Each rev lies in its own directory: the definition's absolute file differs without any change.
    show: laneOf([laneStep('build', { budget: { wall_minutes: 60, tool_minutes: 0 }, definition: { file: '/d/rev/2/steps/build.md', from: 'lane' } }),
      laneStep('review', { gate: true, on_fail: 'build', skill: { name: 'lint-skill', description: '', file: '/d/rev/2/skills/lint-skill.md', from: 'lane', commands: [] } }),
      laneStep('docs', { gate: true, on_fail: 'build' })], { max_rewinds: 3 }),
    files: files({ 'workflow.yaml': 'b', 'steps/build.md': 'y', 'README.md': 'r', 'skills/lint-skill.md': 's', 'tests/happy.yaml': 't' }),
  };
  const summary = patchSummary(before, after);
  assert.deepEqual(summary, {
    steps: [{ id: 'build', change: 'changed', fields: ['预算', '定义'] }, { id: 'review', change: 'changed', fields: ['Skill'] },
      { id: 'docs', change: 'added', fields: [] }, { id: 'lint', change: 'removed', fields: [] }],
    lane: ['自动回退上限'],
    files: [{ path: 'skills/lint-skill.md', status: 'added' }, { path: 'steps/build.md', status: 'modified' }, { path: 'steps/lint.md', status: 'removed' },
      { path: 'tests/happy.yaml', status: 'added' }, { path: 'workflow.yaml', status: 'modified' }],
  });
  assert.equal(patchSummaryText(summary), 'build：预算、定义 · review：Skill · 新增 docs · 删除 lint · 工作流：自动回退上限 · 5 个文件');

  // A skill file the patch rewrote changes every step that uses it; a reorder is the lane's.
  const skilled = laneStep('review', { skill: { name: 'lint-skill', description: '', file: '/d/skills/lint-skill.md', from: 'lane', commands: [] } });
  const reordered = patchSummary({ show: laneOf([laneStep('build'), skilled]), files: files({ 'skills/lint-skill.md': 'one' }) },
    { show: laneOf([skilled, laneStep('build')]), files: files({ 'skills/lint-skill.md': 'two' }) });
  assert.deepEqual(reordered.steps, [{ id: 'review', change: 'changed', fields: ['Skill'] }]);
  assert.deepEqual(reordered.lane, ['步骤顺序']);
  assert.equal(patchSummaryText(reordered), 'review：Skill · 工作流：步骤顺序 · 1 个文件');

  // A rev pf could not describe: only its files are known.
  const blind = patchSummary({ show: null, files: files({ 'workflow.yaml': 'bad' }) }, after);
  assert.deepEqual([blind.steps, blind.lane], [[], []]);
  assert.equal(patchSummaryText(blind), '5 个文件');
});

test('a step\'s access reads in words: the inspector every key (a default marked), the table the declared ones; a change is the step\'s 工具权限', () => {
  assert.equal(accessText(undefined), '文件 不限（默认） · 联网 关（默认） · 禁止 无（默认）');
  assert.equal(accessText({ files: 'read-only', deny: ['push', 'cmd:docker push *'] }), '文件 不改仓库 · 联网 关（默认） · 禁止 push、cmd:docker push *');
  assert.equal(accessText({ files: 'workspace', network: 'open', deny: [] }), '文件 仅工单目录 · 联网 开 · 禁止 无');
  assert.equal(accessSummary(undefined), '');
  assert.equal(accessSummary({ network: 'open' }), '工具权限 联网 开');
  assert.equal(accessSummary({ files: 'read-only', deny: ['push'] }), '工具权限 文件 不改仓库，禁止 push');
  const before = { show: laneOf([laneStep('build'), laneStep('review')]), files: files({ 'workflow.yaml': 'a' }) };
  const after = { show: laneOf([laneStep('build', { access: { network: 'open' } }), laneStep('review')]), files: files({ 'workflow.yaml': 'b' }) };
  assert.deepEqual(patchSummary(before, after).steps, [{ id: 'build', change: 'changed', fields: ['工具权限'] }]);
  // show's access as the page reads it: each key with a value of its set, no access when none
  const read = lane({ name: 'x', steps: [{ id: 'a', access: { files: 'read-only', network: 'bogus', deny: ['push', 3] } }, { id: 'b' }, { id: 'c', access: {} }] });
  assert.deepEqual(read.steps.map(step => step.access), [{ files: 'read-only', deny: ['push'] }, undefined, undefined]);
});

// ---- Narrow windows and phones ----

/** A window whose media queries see `width` px and a `pointer`. */
const screen = (width: number, pointer: 'fine' | 'coarse') => ({
  matchMedia: (query: string) => ({ matches: query.split(' and ').every(part => {
    const max = /max-width:\s*(\d+)px/.exec(part);
    if (max) return width <= Number(max[1]);
    const kind = /pointer:\s*(\w+)/.exec(part);
    return kind ? kind[1] === pointer : false;
  }) }),
}) as unknown as Window;

test('the editor is read-only on a phone only (WorkflowsView: onPhone): a narrow desktop window and a tablet edit', () => {
  assert.equal(onPhone(screen(1280, 'fine')), false);
  assert.equal(onPhone(screen(800, 'fine')), false);
  assert.equal(onPhone(screen(390, 'fine')), false);
  assert.equal(onPhone(screen(820, 'coarse')), false);
  assert.equal(onPhone(screen(390, 'coarse')), true);
  assert.equal(onPhone(screen(700, 'coarse')), true);
});

// ---- AIHub: public workflows, versions, installs ----

test('the list carries each AIHub with its public workflows, tombstones and lane installs, and the lanes to migrate', async t => {
  let reply = Response.json({});
  const original = globalThis.fetch;
  globalThis.fetch = (async () => reply) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  const row = { name: 'notes', status: 'active', latest: 3, publisher: 'Owner', publisherId: 'usr_owner', derivedFrom: null, publishedAt: 't',
    deletedAt: null, mine: true, canDelete: true, drafts: ['d1'] };
  reply = Response.json({ workspace: '/w', builtin: [], local: [], drafts: [], migration: [{ lane: 'old', published: [] }, { lane: '' }],
    hubs: [{ profile: 'team', builtin: false, registry: 'ok', me: { id: 'usr_owner', admin: false }, catalog: [row], deleted: [{ ...row, name: 'gone', status: 'deleted' }],
      projects: ['app'], canInstall: true, installs: [{ name: 'notes', version: 1, latest: 3, status: 'active', contentHash: 'h', installedBy: 'u', installedAt: 't' }] },
    { profile: 'default', builtin: true, registry: 'absent', issue: '这个 AIHub 还没开通公共工作流（要等 v0.3.1 的数据库升级）；草稿仍可在本工作空间使用。', me: null, catalog: [], deleted: [], installs: [] }] });
  const list = await listWorkflows('/w');
  assert.deepEqual(list.migration, [{ lane: 'old', published: [] }]);
  assert.deepEqual(list.hubs.map(hub => [hub.profile, hub.builtin, hub.registry, hub.catalog.map(item => item.name), hub.deleted.map(item => item.status)]),
    [['team', false, 'ok', ['notes'], ['deleted']], ['default', true, 'absent', [], []]]);
  assert.deepEqual(list.hubs[0].installs.map(item => [item.name, item.version, item.latest]), [['notes', 1, 3]]);
  assert.deepEqual([list.hubs[0].canInstall, list.hubs[0].projects, list.hubs[1].canInstall], [true, ['app'], false]);
  assert.equal(list.hubs[1].issue, '这个 AIHub 还没开通公共工作流（要等 v0.3.1 的数据库升级）；草稿仍可在本工作空间使用。');
});

test('a public version, an install and a publish say exactly what was reviewed', async t => {
  const calls: { url: string; init: RequestInit }[] = [];
  let reply = Response.json({});
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return reply; }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  reply = Response.json({ version: { version: 1, contentHash: 'h1', publishedAt: 't' }, latest: 2, status: 'deleted', files: { 'workflow.yaml': 'name: x\n' },
    diff: [{ path: 'README.md', status: 'added', patch: '', added: 1, removed: 0 }] });
  const view = await readPublicVersion('team', 'x', 1);
  assert.equal(calls[0].url, '/api/public-workflows/x/versions/1?profile=team');
  assert.deepEqual([view.version.version, view.latest, view.status, view.files], [1, 2, 'deleted', [{ path: 'workflow.yaml', text: 'name: x\n' }]]);

  reply = Response.json({ install: { name: 'x', version: 2, latest: 2, status: 'active' }, repinned: ['wi_1'] });
  const done = await installWorkflow({ profile: 'team', name: 'x', version: 2, repinUnclaimed: true, confirmRelaxations: false });
  assert.deepEqual([calls[1].url, calls[1].init.method, JSON.parse(String(calls[1].init.body))], ['/api/workflow-installs', 'PUT',
    { profile: 'team', name: 'x', version: 2, repinUnclaimed: true, confirmRelaxations: false }]);
  assert.deepEqual([done.install.version, done.repinned], [2, ['wi_1']]);

  reply = Response.json({ ok: true, lane: 'x', profile: 'team', version: 3 });
  const published = await publishDraft('d'.repeat(16), { rev: 4, profile: 'team', base: 2, contentHash: 'sha256:a', reviewHash: 'r' } as Parameters<typeof publishDraft>[1]);
  assert.deepEqual(JSON.parse(String(calls[2].init.body)), { rev: 4, profile: 'team', base: 2, contentHash: 'sha256:a', reviewHash: 'r' });
  assert.deepEqual(published, { lane: 'x', profile: 'team', version: 3 });

  reply = Response.json({ draft: { id: 'f'.repeat(16), lane: 'x', workspace: '/w', head: 1, editing: true, derivedFrom: null,
    base: { source: 'public', profile: 'team', name: 'x', version: 2 } }, rev: { rev: 1, author: 'import', files: [], findings: [] }, revs: [] }, { status: 201 });
  const draft = await createDraft({ workspace: '/w', name: 'x', from: { source: 'public', profile: 'team', name: 'x' } });
  assert.deepEqual(JSON.parse(String(calls[3].init.body)), { workspace: '/w', name: 'x', from: { source: 'public', profile: 'team', name: 'x' } });
  assert.deepEqual([draft.editing, draft.base, draft.derivedFrom], [true, { source: 'public', profile: 'team', name: 'x', version: 2 }, null]);
});
