import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createDraftService, initializeWorkspace, LaneError, workflow, type DraftScope, type LaneFiles } from '../index.ts';
async function temp(t: { after(fn: () => unknown): void }, prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function laneFiles(name: string, extra = ''): LaneFiles {
  const steps = [
    { id: 'work', run: 'session', brief: 'steps/work.md' },
    { id: 'sync', run: 'tool:sync', brief: '_shared/steps/sync.md' },
  ];
  return {
    'LANE.md': `---\nformat: 1\nlane: ${name}\nsummary: lane ${name}\nsteps: ${JSON.stringify(steps)}\n---\nwork ${name}${extra}\n`,
    'steps/work.md': `do ${name}${extra}\n`,
    '_shared/steps/sync.md': `sync shared${extra}\n`,
  };
}
async function setup(t: { after(fn: () => unknown): void }) {
  const factory = await temp(t, 'wf-factory-');
  for (const name of ['alpha', 'beta']) {
    for (const [path, body] of Object.entries(laneFiles(name))) {
      const dest = join(factory, path.startsWith('_shared/') ? path : join(name, path));
      await mkdir(join(dest, '..'), { recursive: true });
      await writeFile(dest, body);
    }
  }
  const workspace = await temp(t, 'wf-workspace-');
  await initializeWorkspace(factory, workspace);
  const stateDir = await temp(t, 'wf-state-');
  const scope: DraftScope = { workspace, project: 'p1', profile: 'default' };
  const lanes = workflow({ factory, workspace, version: 1 }).lanes;
  return { factory, workspace, stateDir, scope, lanes };
}
const draftService = (stateDir: string, factory: string) => createDraftService({ stateDir, factory, version: 1 });
const isLaneError = (code: string) => (err: unknown) => err instanceof LaneError && err.code === code;
test('draft open, restart recovery, workspace enumeration and same-workspace project continuation', async t => {
  const { factory, workspace, stateDir, scope, lanes } = await setup(t);
  await lanes.write('custom', laneFiles('custom'));
  const service = draftService(stateDir, factory);
  assert.deepEqual(await service.list(scope), []);
  const fresh = await service.open(scope, { kind: 'new', name: 'fresh', summary: 'brand new' });
  assert.match(fresh.id, /^dr_[0-9a-f]{16}$/);
  assert.equal(fresh.workspace, resolve(workspace));
  assert.equal(fresh.project, 'p1');
  assert.equal(fresh.profile, 'default');
  assert.equal(fresh.revision, 1);
  assert.deepEqual(fresh.header, { format: 1, lane: 'fresh', summary: 'brand new', steps: [] });
  assert.equal(fresh.body, '');
  assert.deepEqual(fresh.files, {});
  assert.deepEqual(fresh.conversation, []);
  assert.equal(fresh.input, '');
  const edited = await service.update(scope, fresh.id, {
    ifRevision: 1, body: 'half', input: 'draft prompt',
    conversation: [{ id: 'm1', role: 'user', text: 'hi', at: new Date().toISOString() }],
  });
  assert.equal(edited.revision, 2);
  assert.equal(edited.body, 'half');
  assert.equal(edited.input, 'draft prompt');
  const restarted = draftService(stateDir, factory);
  const list = await restarted.list(scope);
  assert.equal(list.length, 1);
  assert.deepEqual([list[0]!.id, list[0]!.source, list[0]!.inputPending, list[0]!.revision], [fresh.id, undefined, true, 2]);
  const otherProject: DraftScope = { workspace: join(workspace, '.'), project: 'p2', profile: 'other' };
  const read = await restarted.read(otherProject, fresh.id);
  assert.deepEqual([read.body, read.conversation[0]!.text, read.input], ['half', 'hi', 'draft prompt']);
  const continued = await restarted.update(otherProject, fresh.id, { ifRevision: 2, body: 'continued' });
  assert.deepEqual([continued.revision, continued.body], [3, 'continued']);
  const before = await lanes.read('alpha');
  const clone = await restarted.open(scope, { kind: 'clone', name: 'alpha-copy', source: 'alpha' });
  assert.equal(clone.kind, 'clone');
  assert.equal(clone.base?.name, 'alpha');
  assert.equal(clone.base?.hash, before.hash);
  assert.equal(clone.base?.builtin, true);
  assert.equal(clone.header.lane, 'alpha-copy');
  assert.equal(clone.files['LANE.md'], undefined);
  assert.equal(clone.files['_shared/steps/sync.md'], 'sync shared\n');
  assert.equal(clone.files['steps/work.md'], 'do alpha\n');
  assert.match(clone.body, /work alpha/);
  await restarted.discard(scope, clone.id);
  assert.equal((await lanes.read('alpha')).hash, before.hash);
  assert.equal((await restarted.list(scope)).some(row => row.id === clone.id), false);
  const edit = await restarted.open(scope, { kind: 'edit', name: 'custom' });
  assert.equal(edit.kind, 'edit');
  assert.deepEqual([edit.base?.name, edit.base?.builtin, edit.base?.source], ['custom', false, 'workspace']);
  assert.equal(edit.files['_shared/steps/sync.md'], 'sync shared\n');
  await assert.rejects(restarted.open(scope, { kind: 'edit', name: 'alpha' }), isLaneError('lane-readonly'));
  assert.equal((await lanes.list()).some(row => row.name === 'fresh'), false);
});
test('draft baseline and previous track only content revisions and survive restart', async t => {
  const { factory, stateDir, scope, lanes } = await setup(t);
  await lanes.write('custom', laneFiles('custom'));
  const service = draftService(stateDir, factory);
  const draft = await service.open(scope, { kind: 'new', name: 'hist', summary: 'initial' });
  assert.deepEqual(draft.baseline, { name: 'hist', summary: 'initial', header: { format: 1, lane: 'hist', summary: 'initial', steps: [] }, body: '', files: {} });
  assert.equal(draft.previous, undefined);
  const v2 = await service.update(scope, draft.id, { ifRevision: 1, body: 'one' });
  assert.deepEqual([v2.baseline, v2.previous], [draft.baseline, draft.baseline]);
  const v3 = await service.update(scope, draft.id, { ifRevision: 2, input: 'unsent', conversation: [{ id: 'm1', role: 'user', text: 'hi', at: new Date().toISOString() }] });
  assert.deepEqual(v3.previous, v2.previous);
  const v4 = await service.update(scope, draft.id, { ifRevision: 3, body: 'two' });
  assert.deepEqual([v4.baseline?.body, v4.previous?.body, v4.body], ['', 'one', 'two']);
  const reopened = await draftService(stateDir, factory).read(scope, draft.id);
  assert.deepEqual([reopened.baseline, reopened.previous, reopened.body], [draft.baseline, v4.previous, 'two']);
  const edit = await service.open(scope, { kind: 'edit', name: 'custom' });
  assert.equal(edit.baseline?.name, 'custom');
  assert.match(edit.baseline?.body ?? '', /work custom/);
  await assert.rejects(service.update(scope, draft.id, { ifRevision: 4, baseline: {} } as never), isLaneError('lane-invalid'));
});
test('open/update name conflicts, revision CAS and concurrent updates serialize', async t => {
  const { factory, stateDir, scope, lanes } = await setup(t);
  await lanes.write('custom', laneFiles('custom'));
  const service = draftService(stateDir, factory);
  await assert.rejects(service.open(scope, { kind: 'new', name: 'alpha' }), isLaneError('lane-name-conflict'));
  await assert.rejects(service.open(scope, { kind: 'new', name: 'custom' }), isLaneError('lane-name-conflict'));
  await assert.rejects(service.open(scope, { kind: 'new', name: '../bad' }), isLaneError('lane-invalid'));
  const first = await service.open(scope, { kind: 'new', name: 'one' });
  await assert.rejects(service.open(scope, { kind: 'new', name: 'one' }), isLaneError('lane-name-conflict'));
  await assert.rejects(service.open(scope, { kind: 'clone', name: 'alpha', source: 'beta' }), isLaneError('lane-name-conflict'));
  await assert.rejects(service.open(scope, { kind: 'clone', name: 'one', source: 'beta' }), isLaneError('lane-name-conflict'));
  const edit = await service.open(scope, { kind: 'edit', name: 'custom' });
  await assert.rejects(service.update(scope, edit.id, { ifRevision: 1, name: 'alpha', body: 'must not stick' }), isLaneError('lane-name-conflict'));
  await assert.rejects(service.update(scope, edit.id, { ifRevision: 1, name: 'one' }), isLaneError('lane-name-conflict'));
  const unchanged = await service.read(scope, edit.id);
  assert.deepEqual([unchanged.name, unchanged.body, unchanged.revision], ['custom', 'work custom\n', 1]);
  const sameName = await service.update(scope, edit.id, { ifRevision: 1, body: 'edited' });
  assert.equal(sameName.name, 'custom');
  const renamed = await service.update(scope, edit.id, { ifRevision: 2, name: 'custom-renamed' });
  assert.deepEqual([renamed.header.lane, renamed.revision], ['custom-renamed', 3]);
  const synced = await service.update(scope, edit.id, { ifRevision: renamed.revision, summary: 'synced summary' });
  assert.deepEqual([synced.name, synced.header.lane, synced.summary, synced.header.summary], ['custom-renamed', 'custom-renamed', 'synced summary', 'synced summary']);
  await assert.rejects(service.update(scope, first.id, { ifRevision: 1, bogus: 1 } as never), isLaneError('lane-invalid'));
  await assert.rejects(service.update(scope, first.id, { ifRevision: 1, body: 42 } as never), isLaneError('lane-invalid'));
  await assert.rejects(service.update(scope, first.id, { ifRevision: 1, files: { '../x.md': 'x' } }), isLaneError('lane-invalid'));
  await assert.rejects(service.update(scope, first.id, { ifRevision: 1, files: { 'LANE.md': 'x' } }), isLaneError('lane-invalid'));
  const v2 = await service.update(scope, first.id, { ifRevision: 1, body: 'v2' });
  assert.equal(v2.revision, 2);
  await assert.rejects(service.update(scope, first.id, { ifRevision: 1, body: 'late' }), isLaneError('lane-conflict'));
  assert.equal((await service.read(scope, first.id)).body, 'v2');
  const results = await Promise.allSettled([
    service.update(scope, first.id, { ifRevision: 2, body: 'a' }),
    service.update(scope, first.id, { ifRevision: 2, body: 'b' }),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  const after = await service.read(scope, first.id);
  assert.deepEqual([after.revision, ['a', 'b'].includes(after.body)], [3, true]);
  let current = after;
  for (const body of ['manual-1', 'manual-2', 'manual-3']) {
    current = await service.update(scope, first.id, { ifRevision: current.revision, body });
    assert.equal(current.body, body);
  }
  assert.equal(current.revision, 6);
});
test('cross-workspace access is rejected as not found', async t => {
  const { factory, stateDir, scope } = await setup(t);
  const otherScope: DraftScope = { workspace: await temp(t, 'wf-other-'), project: 'p1', profile: 'default' };
  const service = draftService(stateDir, factory);
  const draft = await service.open(scope, { kind: 'new', name: 'mine' });
  assert.deepEqual(await service.list(otherScope), []);
  for (const action of [
    () => service.read(otherScope, draft.id),
    () => service.update(otherScope, draft.id, { ifRevision: 1, body: 'x' }),
    () => service.save(otherScope, draft.id, { ifRevision: 1 }),
    () => service.apply(otherScope, draft.id, { ifRevision: 1, proposalId: 'pr_0000000000000000' }),
    () => service.chat(otherScope, draft.id, { ifRevision: 1, message: 'hi' }, new AbortController().signal),
    () => service.discard(otherScope, draft.id),
  ]) await assert.rejects(action(), isLaneError('lane-not-found'));
  assert.equal((await service.read(scope, draft.id)).body, '');
});
test('save validates header, briefs and names; preserves drafts on failure', async t => {
  const { factory, stateDir, scope, lanes } = await setup(t);
  const service = draftService(stateDir, factory);
  const draft = await service.open(scope, { kind: 'new', name: 'save-me', summary: 'to save' });
  await assert.rejects(service.save(scope, draft.id, { ifRevision: 1 }), isLaneError('lane-invalid'));
  assert.equal((await service.read(scope, draft.id)).revision, 1);
  assert.equal((await lanes.list()).some(row => row.name === 'save-me'), false);
  const step = { id: 'work', run: 'session' as const, brief: 'steps/work.md' };
  const withStep = await service.update(scope, draft.id, {
    ifRevision: 1, header: { format: 1, lane: 'save-me', summary: 'to save', steps: [step] },
  });
  await assert.rejects(service.save(scope, draft.id, { ifRevision: withStep.revision }), isLaneError('lane-invalid'));
  assert.equal((await service.read(scope, draft.id)).header.steps.length, 1);
  const withFile = await service.update(scope, draft.id, {
    ifRevision: withStep.revision, files: { 'steps/work.md': 'do work\n', 'unused.txt': 'drop me\n' },
  });
  const saved = await service.save(scope, draft.id, { ifRevision: withFile.revision });
  assert.deepEqual([saved.header.lane, saved.hash.startsWith('sha256:'), saved.pin.source, saved.builtin, saved.readonly],
    ['save-me', true, 'workspace', false, false]);
  assert.deepEqual([saved.files['steps/work.md'], saved.files['unused.txt']], ['do work\n', undefined]);
  assert.equal((await service.list(scope)).some(row => row.id === draft.id), false);
  assert.equal((await lanes.read('save-me')).header.lane, 'save-me');
  const colliding = await service.open(scope, { kind: 'new', name: 'collide', summary: 'c' });
  const collidingReady = await service.update(scope, colliding.id, { ifRevision: 1, header: { format: 1, lane: 'collide', summary: 'c', steps: [step] }, files: { 'steps/work.md': 'x' } });
  await lanes.write('collide', laneFiles('collide'));
  await assert.rejects(service.save(scope, colliding.id, { ifRevision: collidingReady.revision }), isLaneError('lane-name-conflict'));
  assert.ok(await service.read(scope, colliding.id));
  const badHeader = await service.open(scope, { kind: 'new', name: 'bad-header', summary: 'bad' });
  const updated = await service.update(scope, badHeader.id, {
    ifRevision: 1,
    header: { format: 1, lane: 'bad-header', summary: 'bad', steps: [{ id: 'work', run: 'session', brief: 'steps/work.md', back: ['missing'] }] } as never,
    files: { 'steps/work.md': 'x' },
  });
  await assert.rejects(service.save(scope, badHeader.id, { ifRevision: updated.revision }), isLaneError('lane-invalid'));
  assert.equal((await service.read(scope, badHeader.id)).revision, updated.revision);
});
test('edit save detects external baseline changes, supports same-name and rename saves', async t => {
  const { factory, stateDir, scope, lanes } = await setup(t);
  await lanes.write('custom', laneFiles('custom'));
  await lanes.write('same', laneFiles('same'));
  await lanes.write('renamable', laneFiles('renamable'));
  const service = draftService(stateDir, factory);
  const before = await lanes.read('custom');
  const edit = await service.open(scope, { kind: 'edit', name: 'custom' });
  await lanes.write('custom', laneFiles('custom', ' changed'), { ifHash: before.hash });
  await assert.rejects(service.save(scope, edit.id, { ifRevision: 1 }), isLaneError('lane-conflict'));
  assert.equal((await service.read(scope, edit.id)).revision, 1);
  await service.discard(scope, edit.id);
  const deleteDraft = await service.open(scope, { kind: 'edit', name: 'custom' });
  await lanes.remove('custom', { ifHash: (await lanes.read('custom')).hash });
  await assert.rejects(service.save(scope, deleteDraft.id, { ifRevision: 1 }), isLaneError('lane-conflict'));
  assert.ok(await service.read(scope, deleteDraft.id));
  const same = await service.open(scope, { kind: 'edit', name: 'same' });
  const sameEdited = await service.update(scope, same.id, { ifRevision: 1, body: 'updated same\n' });
  const sameSaved = await service.save(scope, same.id, { ifRevision: sameEdited.revision });
  assert.match(sameSaved.files['LANE.md']!, /updated same/);
  await assert.rejects(service.read(scope, same.id), isLaneError('lane-not-found'));
  const rename = await service.open(scope, { kind: 'edit', name: 'renamable' });
  const renamed = await service.update(scope, rename.id, { ifRevision: 1, name: 'renamed' });
  const renameSaved = await service.save(scope, rename.id, { ifRevision: renamed.revision });
  assert.equal(renameSaved.header.lane, 'renamed');
  assert.deepEqual((await lanes.list()).map(row => row.name).filter(n => n === 'renamed' || n === 'renamable'), ['renamed']);
  await assert.rejects(lanes.read('renamable'), isLaneError('lane-not-found'));
});
test('discard checks optional revision and removes only that draft', async t => {
  const { factory, stateDir, scope } = await setup(t);
  const service = draftService(stateDir, factory);
  const a = await service.open(scope, { kind: 'new', name: 'a' });
  const b = await service.open(scope, { kind: 'new', name: 'b' });
  await assert.rejects(service.discard(scope, a.id, { ifRevision: 99 }), isLaneError('lane-conflict'));
  await service.discard(scope, a.id, { ifRevision: 1 });
  await assert.rejects(service.read(scope, a.id), isLaneError('lane-not-found'));
  assert.equal((await service.read(scope, b.id)).name, 'b');
});
