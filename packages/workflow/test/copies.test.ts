import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  contentHash, inspectLanes, LaneError, readLaneDirectory, shortHash, workflow, type LaneFiles,
  type LaneSessionPort,
} from '../index.ts';
import { nextVersionLabel } from '../src/service/installed.ts';
import { laneCode as isCode, laneFiles, makeFactory, temp, writeLane } from './write-lane.ts';

function filesWithoutName(name: string, target: string, extra = ''): LaneFiles {
  const files = laneFiles(name, true, extra);
  const header = files['LANE.md']!.replace(`lane: ${name}`, `lane: ${target}`);
  return { ...files, 'LANE.md': header };
}

function fakeSessions() {
  const calls: string[] = [];
  const busy = new Set<string>();
  let bound: string[] = [];
  const port: LaneSessionPort = {
    busy: id => busy.has(id),
    async close(id) { calls.push(`close:${id}`); },
    async archive(id) { calls.push(`archive:${id}`); bound = bound.filter(item => item !== id); },
    async list() { return [...bound]; },
  };
  return {
    port, calls, busy, setBound(ids: string[]) { bound = [...ids]; },
    setBusy(id: string, value = true) { if (value) busy.add(id); else busy.delete(id); },
  };
}

async function setup(t: { after(fn: () => unknown): void }, withSessions = false) {
  const factory = await makeFactory(t);
  const local = join(await temp(t, 'host-'), 'custom-workflows');
  const sessions = withSessions ? fakeSessions() : undefined;
  const workflowService = workflow({ factory, custom: local, ...(sessions ? { sessions: sessions.port } : {}) });
  const lanes = workflowService.lanes;
  const manifestPath = join(local, '_versions/lanes.json');
  return { factory, lanes, sessions, local, manifestPath };
}

function validNewCopyFiles(name: string): LaneFiles {
  return laneFiles(name);
}

async function withValidNewCopy(lanes: Awaited<ReturnType<typeof setup>>['lanes'], name: string) {
  const copy = await lanes.openCopy({ kind: 'new', name, summary: `lane ${name}` });
  const files = validNewCopyFiles(name);
  await lanes.writeCopy(copy.id, { path: 'LANE.md', content: files['LANE.md']! });
  await lanes.writeCopy(copy.id, { path: 'steps/work.md', content: files['steps/work.md']! });
  await lanes.writeCopy(copy.id, { path: '_shared/steps/sync.md', content: files['_shared/steps/sync.md']! });
  return copy;
}

test('new copy writes raw files and metadata last; copy writes are single-file atomic with ifHash', async t => {
  const { lanes, local } = await setup(t);
  const copy = await lanes.openCopy({ kind: 'new', name: 'fresh', summary: 'brand new' });
  assert.match(copy.id, /^wf_[0-9a-f]{16}$/);
  assert.equal(copy.kind, 'new');
  assert.equal(copy.name, 'fresh');
  assert.deepEqual(copy.header, { format: 1, lane: 'fresh', summary: 'brand new', steps: [] });
  const metaPath = join(local, `_drafts/${copy.id}.json`);
  const meta = JSON.parse(await readFile(metaPath, 'utf8'));
  assert.deepEqual(Object.keys(meta).sort(), ['baseHash', 'createdAt', 'kind']);
  assert.equal('name' in meta, false);
  assert.equal((await lanes.listCopies())[0]?.id, copy.id);
  const raw = await lanes.readCopy(copy.id);
  assert.equal(raw.files['LANE.md'], copy.files['LANE.md']);
  assert.deepEqual(raw.errors, []);
  const edited = await lanes.writeCopy(copy.id, { ifHash: copy.hash, path: 'LANE.md', content: 'not yaml' });
  assert.equal(edited.files['LANE.md'], 'not yaml');
  assert.equal(edited.errors.length > 0, true);
  await assert.rejects(lanes.writeCopy(copy.id, { ifHash: copy.hash, path: 'steps/a.md', content: 'late' }), isCode('lane-conflict'));
  assert.equal(existsSync(join(local, `_drafts/${copy.id}/steps/a.md`)), false);
  await assert.rejects(lanes.writeCopy(copy.id, { path: '../escape', content: 'x' }), isCode('lane-invalid'));
});

test('a copy without steps or summary yet reads without errors, saving it is refused, and a broken header still reports its error', async t => {
  const { lanes } = await setup(t);
  const copy = await lanes.openCopy({ kind: 'new', name: 'blank' });
  assert.deepEqual(copy.header, { format: 1, lane: 'blank', summary: '', steps: [] });
  assert.deepEqual(copy.errors, []);
  assert.deepEqual((await lanes.listCopies())[0]?.errors ?? [], []);
  await assert.rejects(lanes.saveCopy(copy.id), isCode('lane-invalid'));
  const head = (yaml: string) => `---\n${yaml}\n---\n`;
  await lanes.writeCopy(copy.id, { path: 'LANE.md', content: head('format: 1\nlane: blank\nsummary: ready\nsteps: []') });
  await assert.rejects(lanes.saveCopy(copy.id), (err: unknown) => err instanceof LaneError && err.code === 'lane-invalid' && /steps/.test(err.message));
  for (const broken of [head('format: 1\nlane: blank\nsummary: s\nsteps: later'), head('format: 1\nlane: blank\nsummary: s'),
    head('format: 1\nsummary: s\nsteps: []'), head('format: 1\nlane: blank\nsteps: []'), 'only a body\n']) {
    const view = await lanes.writeCopy(copy.id, { path: 'LANE.md', content: broken });
    assert.equal(view.header, null, broken);
    assert.equal(view.errors.length, 1, broken);
  }
  const missing = await lanes.writeCopy(copy.id, { path: 'LANE.md',
    content: head("format: 1\nlane: blank\nsummary: ''\nsteps:\n  - id: work\n    run: session\n    brief: steps/work.md") });
  assert.match(missing.errors.join(), /缺少 steps\/work\.md/);
});

test('save publishes a version, unchanged content adds none, and version labels use UTC day sequence', async t => {
  const { lanes, local, manifestPath } = await setup(t);
  const copy = await withValidNewCopy(lanes, 'fresh');
  const first = await lanes.saveCopy(copy.id);
  assert.equal(first.header.lane, 'fresh');
  assert.equal(first.pin.source, 'workspace');
  assert.equal('readonly' in first, false);
  const laneManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const entry = laneManifest.lanes.fresh;
  assert.equal(entry.id, copy.id);
  assert.deepEqual(entry.source, { kind: 'workspace' });
  assert.equal(entry.versions.length, 1);
  assert.match(entry.versions[0].label, /^\d{8}\.1$/);
  assert.equal(entry.versions[0].hash, contentHash(first.files));
  assert.equal(first.versionLabel, entry.versions[0].label);
  assert.equal((await lanes.read('fresh')).versionLabel, entry.versions[0].label);
  const listed = (await lanes.list()).find(row => row.name === 'fresh');
  assert.equal(listed?.versionLabel, entry.versions[0].label);
  assert.equal(listed?.id, copy.id);
  const meta = JSON.parse(await readFile(join(local, `_drafts/${copy.id}.json`), 'utf8'));
  assert.deepEqual([meta.kind, meta.baseHash, meta.lastSavedName], ['new', first.hash, 'fresh']);
  const second = await lanes.saveCopy(copy.id);
  assert.equal(second.hash, first.hash);
  const unchanged = JSON.parse(await readFile(manifestPath, 'utf8')).lanes.fresh;
  assert.equal(unchanged.versions.length, 1);
  await lanes.writeCopy(copy.id, { ifHash: second.hash, path: 'steps/work.md', content: 'changed\n' });
  const third = await lanes.saveCopy(copy.id);
  const changed = JSON.parse(await readFile(manifestPath, 'utf8')).lanes.fresh;
  assert.equal(changed.versions.length, 2);
  const day1 = changed.versions[0].label.slice(0, 8);
  const day2 = changed.versions[1].label.slice(0, 8);
  assert.equal(changed.versions[1].label, day2 === day1 ? `${day1}.2` : `${day2}.1`);
  assert.equal(changed.versions[1].hash, third.hash);
  assert.equal(third.versionLabel, changed.versions[1].label);
});

test('save edit rename migrates the manifest key once, swaps directories, and cleans stale old directories on rerun', async t => {
  const { lanes, local, manifestPath } = await setup(t);
  await writeLane(lanes, 'custom', laneFiles('custom'));
  const before = await lanes.read('custom');
  const edit = await lanes.openCopy({ kind: 'edit', name: 'custom' });
  assert.equal(edit.lastSavedName, 'custom');
  assert.equal(edit.baseHash, before.hash);
  const target = filesWithoutName('custom', 'renamed', ' renamed');
  await lanes.writeCopy(edit.id, { path: 'LANE.md', content: target['LANE.md']! });
  await lanes.writeCopy(edit.id, { path: 'steps/work.md', content: target['steps/work.md']! });
  const saved = await lanes.saveCopy(edit.id);
  assert.equal(saved.header.lane, 'renamed');
  assert.equal(existsSync(join(local, 'renamed/LANE.md')), true);
  assert.equal(existsSync(join(local, 'custom')), false);
  const doc = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal('custom' in doc.lanes, false);
  assert.equal(doc.lanes.renamed.id, edit.id);
  assert.equal(doc.lanes.renamed.versions.length, 2);
  assert.equal((await lanes.list()).filter(row => row.name === 'custom' || row.name === 'renamed').map(row => row.name).join(','), 'renamed');
  const meta = JSON.parse(await readFile(join(local, `_drafts/${edit.id}.json`), 'utf8'));
  assert.deepEqual([meta.baseHash, meta.lastSavedName], [saved.hash, 'renamed']);
  await mkdir(join(local, 'stale-old'), { recursive: true });
  await writeFile(join(local, 'stale-old/LANE.md'), laneFiles('stale-old')['LANE.md']!);
  await writeFile(join(local, `_drafts/${edit.id}.json`), JSON.stringify({ ...meta, lastSavedName: 'stale-old' }));
  const rerun = await lanes.saveCopy(edit.id);
  assert.equal(rerun.hash, saved.hash);
  assert.equal(existsSync(join(local, 'stale-old')), false);
  assert.equal(existsSync(join(local, 'renamed/LANE.md')), true);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).lanes.renamed.versions.length, 2);
});

test('clone copies a lane under a new identity; save validates the snapshot and keeps the copy on failure', async t => {
  const { lanes, manifestPath } = await setup(t);
  const clone = await lanes.openCopy({ kind: 'clone', name: 'alpha-copy', source: 'alpha' });
  assert.match(clone.id, /^wf_[0-9a-f]{16}$/);
  assert.equal(clone.kind, 'clone');
  assert.equal(clone.header?.lane, 'alpha-copy');
  assert.equal(clone.name, 'alpha-copy');
  assert.match(clone.files['LANE.md']!, /lane: alpha-copy/);
  assert.equal(clone.files['_shared/steps/sync.md'], 'sync shared\n');
  const saved = await lanes.saveCopy(clone.id);
  assert.equal(saved.header.lane, 'alpha-copy');
  const doc = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(doc.lanes['alpha-copy'].id, clone.id);
  assert.equal(doc.lanes.alpha, undefined);
  assert.equal((await lanes.read('alpha')).builtin, true);
  const broken = await lanes.openCopy({ kind: 'new', name: 'broken-save', summary: 's' });
  await assert.rejects(lanes.saveCopy(broken.id), isCode('lane-invalid'));
  assert.equal((await lanes.readCopy(broken.id)).files['LANE.md'], broken.files['LANE.md']);
  assert.equal((await lanes.listCopies()).some(row => row.id === broken.id), true);
  const missing = await lanes.openCopy({ kind: 'new', name: 'missing-brief', summary: 's' });
  await lanes.writeCopy(missing.id, { path: 'LANE.md', content: validNewCopyFiles('missing-brief')['LANE.md']! });
  await assert.rejects(lanes.saveCopy(missing.id), (err: unknown) => err instanceof LaneError && err.code === 'lane-invalid' && /缺少 steps\/work\.md/.test(err.message));
  const other = await lanes.openCopy({ kind: 'new', name: 'other-name', summary: 's' });
  const files = validNewCopyFiles('broken-save');
  await lanes.writeCopy(other.id, { path: 'LANE.md', content: files['LANE.md']! });
  await lanes.writeCopy(other.id, { path: 'steps/work.md', content: files['steps/work.md']! });
  await lanes.writeCopy(other.id, { path: '_shared/steps/sync.md', content: files['_shared/steps/sync.md']! });
  await assert.rejects(lanes.saveCopy(other.id), isCode('lane-name-conflict'));
  assert.equal((await lanes.readCopy(other.id)).name, 'broken-save');
});

test('save crash seams leave a recoverable pending save and rerun deduplicates the version', async t => {
  const { factory, lanes, local, manifestPath } = await setup(t);
  const copy = await withValidNewCopy(lanes, 'crash');
  const code = "import { workflow } from '@polyforge/workflow/host'; const [f, c, id] = process.argv.slice(1); await workflow({ factory: f, custom: c }).lanes.saveCopy(id);";
  const root = join(import.meta.dirname, '../../..');
  const run = spawnSync(process.execPath, ['--conditions=source', '--input-type=module', '-e', code, factory, local, copy.id], {
    cwd: root, encoding: 'utf8', env: { ...process.env, PF_CRASH_AT: 'lane.version-appended' },
  });
  assert.equal(run.status, null, run.stderr);
  assert.equal(run.signal, 'SIGKILL');
  assert.equal(existsSync(join(local, 'crash')), false);
  const pending = (await lanes.list()).find(row => row.name === 'crash');
  assert.deepEqual([pending?.pending, pending?.versionLabel, pending?.id], [true, '待完成保存', copy.id]);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).lanes.crash.versions.length, 1);
  const reopened = await lanes.openCopy({ kind: 'edit', name: 'crash' });
  assert.equal(reopened.id, copy.id);
  await assert.rejects(lanes.discardCopy(copy.id), (err: unknown) => err instanceof LaneError && err.code === 'lane-conflict' && /待完成保存/.test(err.message));
  const saved = await lanes.saveCopy(copy.id);
  assert.equal(saved.header.lane, 'crash');
  assert.equal(existsSync(join(local, 'crash/LANE.md')), true);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).lanes.crash.versions.length, 1);
  assert.equal((await lanes.list()).find(row => row.name === 'crash')?.pending, undefined);
});

test('rename crash between the new and old published directories reruns to one lane and one version', async t => {
  const { factory, lanes, local, manifestPath } = await setup(t);
  await writeLane(lanes, 'custom', laneFiles('custom'));
  const edit = await lanes.openCopy({ kind: 'edit', name: 'custom' });
  const target = filesWithoutName('custom', 'renamed', ' renamed');
  await lanes.writeCopy(edit.id, { path: 'LANE.md', content: target['LANE.md']! });
  const code = "import { workflow } from '@polyforge/workflow/host'; const [f, c, id] = process.argv.slice(1); await workflow({ factory: f, custom: c }).lanes.saveCopy(id);";
  const root = join(import.meta.dirname, '../../..');
  const run = spawnSync(process.execPath, ['--conditions=source', '--input-type=module', '-e', code, factory, local, edit.id], {
    cwd: root, encoding: 'utf8', env: { ...process.env, PF_CRASH_AT: 'lane.rename-published' },
  });
  assert.equal(run.status, null, run.stderr);
  assert.equal(run.signal, 'SIGKILL');
  assert.equal(existsSync(join(local, 'custom/LANE.md')), true);
  assert.equal(existsSync(join(local, 'renamed/LANE.md')), true);
  const before = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal('custom' in before.lanes, false);
  assert.equal(before.lanes.renamed.versions.length, 2);
  await assert.rejects(lanes.discardCopy(edit.id), (err: unknown) => err instanceof LaneError && err.code === 'lane-conflict' && /待完成保存，请先重新保存或删除/.test(err.message));
  const saved = await lanes.saveCopy(edit.id);
  assert.equal(saved.header.lane, 'renamed');
  assert.equal(existsSync(join(local, 'custom')), false);
  assert.equal(existsSync(join(local, 'renamed/LANE.md')), true);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).lanes.renamed.versions.length, 2);
});

test('corrupt lanes.json blocks list, writes and reconciliation but read falls back to the short hash', async t => {
  const { lanes, local, manifestPath } = await setup(t, true);
  await writeLane(lanes, 'custom', laneFiles('custom'));
  const before = await lanes.read('custom');
  const orphan = join(local, '_drafts/wf_aaaaaaaaaaaaaaaa');
  await mkdir(join(orphan, 'steps'), { recursive: true });
  await writeFile(join(orphan, 'LANE.md'), laneFiles('custom')['LANE.md']!);
  await writeFile(manifestPath, '{broken');
  const corrupt = await readFile(manifestPath, 'utf8');
  await assert.rejects(lanes.list(), isCode('lane-invalid'));
  await assert.rejects(lanes.reconcile(), isCode('lane-invalid'));
  await assert.rejects(writeLane(lanes, 'other', laneFiles('other')), isCode('lane-invalid'));
  await assert.rejects(lanes.openCopy({ kind: 'new', name: 'other' }), isCode('lane-invalid'));
  assert.equal(await readFile(manifestPath, 'utf8'), corrupt);
  assert.equal(existsSync(join(local, 'other')), false);
  assert.equal(existsSync(orphan), true);
  const read = await lanes.read('custom');
  assert.equal(read.hash, before.hash);
  assert.equal(read.versionLabel, shortHash(before.hash));
  await writeFile(manifestPath, JSON.stringify({ format: 1, lanes: [] }));
  await assert.rejects(lanes.list(), isCode('lane-invalid'));
  assert.equal((await lanes.read('custom')).versionLabel, shortHash(before.hash));
});

test('a lane without a recorded version shows its short hash; a repeated hash shows its latest label', async t => {
  const { factory, lanes, local, manifestPath } = await setup(t);
  await mkdir(join(local, 'legacy'), { recursive: true });
  for (const [path, body] of Object.entries(laneFiles('legacy'))) {
    await mkdir(join(local, 'legacy', path, '..'), { recursive: true });
    await writeFile(join(local, 'legacy', path), body);
  }
  const legacy = await lanes.read('legacy');
  assert.equal(legacy.versionLabel, shortHash(legacy.hash));
  assert.equal((await lanes.list()).find(row => row.name === 'legacy')?.versionLabel, shortHash(legacy.hash));
  await writeLane(lanes, 'fresh', laneFiles('fresh'));
  const doc = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(doc.lanes.legacy, undefined);
  const fresh = await lanes.read('fresh');
  doc.lanes.fresh.versions = [{ label: '20260101.1', hash: 'sha256:' + '0'.repeat(64), savedAt: '2026-01-01T00:00:00Z' }];
  await writeFile(manifestPath, JSON.stringify(doc));
  assert.equal((await lanes.read('fresh')).versionLabel, shortHash(fresh.hash));
  doc.lanes.fresh.versions.push({ label: '20260101.2', hash: fresh.hash, savedAt: '2026-01-01T00:00:01Z' });
  await writeFile(manifestPath, JSON.stringify(doc));
  assert.equal((await lanes.read('fresh')).versionLabel, '20260101.2');
  assert.equal((await lanes.list()).find(row => row.name === 'fresh')?.versionLabel, '20260101.2');
});

test('versions and version content list history, reject missing content, and start-from-version resets the copy', async t => {
  const { lanes, local, sessions } = await setup(t, true);
  const copy = await withValidNewCopy(lanes, 'historic');
  const first = await lanes.saveCopy(copy.id);
  await lanes.writeCopy(copy.id, { ifHash: first.hash, path: 'steps/work.md', content: 'second\n' });
  await lanes.saveCopy(copy.id);
  const listed = await lanes.versions('historic');
  assert.equal(listed.length, 2);
  assert.equal(listed[0]!.label !== listed[1]!.label, true);
  assert.equal(listed[1]!.current, true);
  const oldContent = await lanes.versionContent('historic', listed[0]!.label);
  assert.equal(oldContent.files['steps/work.md'], 'do historic\n');
  assert.equal(oldContent.header.lane, 'historic');
  await assert.rejects(lanes.versionContent('historic', 'missing'), isCode('lane-not-found'));
  await assert.rejects(lanes.versionContent('missing', listed[0]!.label), isCode('lane-not-found'));
  const edit = await lanes.openCopy({ kind: 'edit', name: 'historic' });
  sessions!.setBusy(edit.id, true);
  await assert.rejects(lanes.writeCopy(edit.id, { path: 'steps/work.md', content: 'x\n' }), isCode('lane-running'));
  await assert.rejects(lanes.saveCopy(edit.id), isCode('lane-running'));
  await assert.rejects(lanes.startFromVersion('historic', listed[0]!.label), isCode('lane-running'));
  sessions!.setBusy(edit.id, false);
  const started = await lanes.startFromVersion('historic', listed[0]!.label);
  assert.equal(started.id, edit.id);
  assert.equal(started.kind, 'edit');
  assert.equal(started.lastSavedName, 'historic');
  assert.equal(started.baseHash, listed[0]!.hash);
  assert.equal(started.files['steps/work.md'], 'do historic\n');
  assert.equal(started.header?.lane, 'historic');
  await assert.rejects(lanes.startFromVersion('historic', 'missing'), isCode('lane-not-found'));
  await assert.rejects(lanes.startFromVersion('missing', listed[0]!.label), isCode('lane-not-found'));
  const savedAgain = await lanes.saveCopy(edit.id);
  assert.equal(savedAgain.files['steps/work.md'], 'do historic\n');
  assert.equal(savedAgain.hash, first.hash);
  assert.equal((await lanes.versions('historic')).length, 3);
  assert.equal(existsSync(join(local, '_drafts', `${edit.id}.json`)), true);
});

test('reconciliation removes orphan copies, keeps pending saves, deletes missing entries, and archives only stale bound sessions', async t => {
  const { lanes, local, manifestPath, sessions } = await setup(t, true);
  const port = sessions!;
  const doc = { format: 1, lanes: {} as Record<string, unknown> };
  const hash = contentHash(laneFiles('pending'));
  const orphanId = 'wf_aaaaaaaaaaaaaaaa';
  await mkdir(join(local, '_drafts', orphanId, 'steps'), { recursive: true });
  await writeFile(join(local, '_drafts', orphanId, 'LANE.md'), laneFiles('orphan')['LANE.md']!);
  const pendingId = 'wf_bbbbbbbbbbbbbbbb';
  const goneId = 'wf_cccccccccccccccc';
  const staleId = 'wf_dddddddddddddddd';
  doc.lanes.pending = { id: pendingId, source: { kind: 'workspace' }, versions: [{ label: '20260101.1', hash, savedAt: '2026-01-01T00:00:00Z' }] };
  doc.lanes.gone = { id: goneId, source: { kind: 'workspace' }, versions: [] };
  await mkdir(join(local, '_drafts', pendingId), { recursive: true });
  await writeFile(join(local, '_drafts', pendingId, 'LANE.md'), laneFiles('pending')['LANE.md']!);
  await writeFile(join(local, `_drafts/${pendingId}.json`), JSON.stringify({ kind: 'new', baseHash: hash, lastSavedName: 'pending', createdAt: '2026-01-01T00:00:00Z' }));
  await mkdir(join(local, '_versions'));
  await writeFile(manifestPath, JSON.stringify(doc));
  port.setBound([pendingId, goneId, staleId]);
  const listed = await lanes.list();
  assert.equal(listed.find(row => row.name === 'pending')?.pending, true);
  assert.equal(listed.find(row => row.name === 'pending')?.versionLabel, '待完成保存');
  assert.equal(existsSync(join(local, '_drafts', orphanId)), true);
  assert.equal(port.calls.length, 0);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).lanes.gone !== undefined, true);
  await lanes.reconcile();
  assert.equal(existsSync(join(local, '_drafts', orphanId)), false);
  assert.equal(existsSync(join(local, '_drafts', pendingId)), true);
  assert.equal(existsSync(join(local, `_drafts/${pendingId}.json`)), true);
  const after = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal('gone' in after.lanes, false);
  assert.equal(after.lanes.pending.id, pendingId);
  assert.deepEqual(port.calls.sort(), [`archive:${goneId}`, `archive:${staleId}`].sort());
  port.calls.length = 0;
  await lanes.reconcile();
  assert.equal(port.calls.length, 0);
});

test('delete closes the session, archives, removes old lastSavedName directories and keeps content; pending saves can be deleted', async t => {
  const { lanes, local, manifestPath, sessions } = await setup(t, true);
  const port = sessions!;
  await writeLane(lanes, 'custom', laneFiles('custom'));
  const edit = await lanes.openCopy({ kind: 'edit', name: 'custom' });
  const saved = await lanes.saveCopy(edit.id);
  const pin = saved.pin;
  for (const [path, body] of Object.entries(laneFiles('old-left'))) {
    await mkdir(join(local, 'old-left', path, '..'), { recursive: true });
    await writeFile(join(local, 'old-left', path), body);
  }
  const metaPath = join(local, `_drafts/${edit.id}.json`);
  const meta = JSON.parse(await readFile(metaPath, 'utf8'));
  await writeFile(metaPath, JSON.stringify({ ...meta, lastSavedName: 'old-left' }));
  const current = await lanes.read('custom');
  const oldLeftContent = join(local, '_versions/content', contentHash(laneFiles('old-left')).slice(7));
  assert.equal(existsSync(oldLeftContent), false);
  port.setBusy(edit.id, true);
  await assert.rejects(lanes.remove('custom', { ifHash: current.hash }), isCode('lane-running'));
  assert.equal(port.calls.length, 0);
  port.setBusy(edit.id, false);
  await lanes.remove('custom', { ifHash: current.hash });
  assert.equal(existsSync(join(local, 'custom')), false);
  assert.equal(existsSync(join(local, 'old-left')), false);
  assert.equal(existsSync(oldLeftContent), true);
  assert.equal(existsSync(join(local, `_drafts/${edit.id}`)), false);
  assert.equal(existsSync(metaPath), false);
  const doc = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(Object.keys(doc.lanes).length, 0);
  assert.deepEqual(port.calls, [`close:${edit.id}`, `archive:${edit.id}`]);
  const restored = await lanes.snapshot('custom', join(local, 'restored'), pin);
  assert.equal(restored.pin.hash, pin.hash);
  const pendingId = 'wf_eeeeeeeeeeeeeeee';
  const pendingFiles = laneFiles('pending-del');
  const pendingHash = contentHash(pendingFiles);
  const pendingDoc = { format: 1, lanes: { 'pending-del': { id: pendingId, source: { kind: 'workspace' }, versions: [{ label: '20260101.1', hash: pendingHash, savedAt: '2026-01-01T00:00:00Z' }] } } };
  await writeFile(manifestPath, JSON.stringify(pendingDoc));
  await mkdir(join(local, '_drafts', pendingId), { recursive: true });
  await writeFile(join(local, '_drafts', pendingId, 'LANE.md'), pendingFiles['LANE.md']!);
  await writeFile(join(local, `_drafts/${pendingId}.json`), JSON.stringify({ kind: 'edit', baseHash: pendingHash, lastSavedName: 'pending-del', createdAt: '2026-01-01T00:00:00Z' }));
  await lanes.remove('pending-del', { ifHash: pendingHash });
  assert.equal(existsSync(join(local, `_drafts/${pendingId}`)), false);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).lanes['pending-del'], undefined);
  assert.equal(port.calls.includes(`archive:${pendingId}`), true);
});

test('discard deletes unsaved new copies with close/archive and resets saved copies to formal content in order', async t => {
  const { lanes, local, sessions } = await setup(t, true);
  const port = sessions!;
  const fresh = await lanes.openCopy({ kind: 'new', name: 'throwaway' });
  port.setBusy(fresh.id, true);
  await assert.rejects(lanes.discardCopy(fresh.id), isCode('lane-running'));
  port.setBusy(fresh.id, false);
  await lanes.discardCopy(fresh.id);
  assert.equal(existsSync(join(local, `_drafts/${fresh.id}`)), false);
  assert.equal(existsSync(join(local, `_drafts/${fresh.id}.json`)), false);
  assert.deepEqual(port.calls, [`close:${fresh.id}`, `archive:${fresh.id}`]);
  port.calls.length = 0;
  await writeLane(lanes, 'custom', laneFiles('custom'));
  const formal = await lanes.read('custom');
  const edit = await lanes.openCopy({ kind: 'edit', name: 'custom' });
  await lanes.writeCopy(edit.id, { path: 'steps/work.md', content: 'dirty' });
  await writeFile(join(local, `_drafts/${edit.id}/extra.md`), 'extra');
  await writeFile(join(local, `_drafts/${edit.id}.json`), JSON.stringify({ kind: 'edit', baseHash: formal.hash, lastSavedName: 'custom', createdAt: '2026-01-01T00:00:00Z' }));
  await lanes.discardCopy(edit.id);
  const reset = await lanes.readCopy(edit.id);
  assert.equal(reset.files['steps/work.md'], formal.files['steps/work.md']);
  assert.equal(reset.files['extra.md'], undefined);
  assert.equal(existsSync(join(local, `_drafts/${edit.id}/extra.md`)), false);
  assert.equal(reset.baseHash, formal.hash);
  assert.equal(reset.lastSavedName, 'custom');
  assert.equal(reset.createdAt, '2026-01-01T00:00:00Z');
  assert.equal(port.calls.length, 0);
  await lanes.discardCopy(edit.id);
  assert.equal((await lanes.readCopy(edit.id)).files['steps/work.md'], formal.files['steps/work.md']);
});

test('a hand-placed lane that does not load opens as it stands, is repaired and saved', async t => {
  const { lanes, local } = await setup(t);
  const files = laneFiles('handmade');
  const broken = { ...files, 'LANE.md': files['LANE.md']!.replace('steps: [', 'steps: [[') };
  for (const [path, body] of Object.entries(broken)) {
    await mkdir(join(local, 'handmade', path, '..'), { recursive: true });
    await writeFile(join(local, 'handmade', path), body);
  }
  const entry = async () => (await lanes.list()).find(row => row.name === 'handmade');
  assert.ok((await entry())?.error);
  await assert.rejects(lanes.read('handmade'), isCode('lane-invalid'));

  const copy = await lanes.openCopy({ kind: 'edit', name: 'handmade' });
  assert.deepEqual(copy.files, broken);
  assert.equal(copy.header, null);
  assert.equal(copy.errors.length, 1);
  assert.equal(copy.dropsOnDiscard, undefined);
  await lanes.writeCopy(copy.id, { path: 'steps/work.md', content: 'dirty' });
  await lanes.discardCopy(copy.id);
  assert.deepEqual((await lanes.readCopy(copy.id)).files, broken);

  await lanes.writeCopy(copy.id, { path: 'LANE.md', content: files['LANE.md']! });
  assert.deepEqual((await lanes.saveCopy(copy.id)).files, files);
  assert.equal((await entry())?.error, undefined);
  assert.deepEqual((await lanes.read('handmade')).files, files);

  const builtinEdit = await lanes.openCopy({ kind: 'edit', name: 'alpha' });
  assert.equal(builtinEdit.builtin, true);
  assert.equal(builtinEdit.dropsOnDiscard, true);
  assert.equal((await lanes.listCopies()).find(row => row.id === builtinEdit.id)?.dropsOnDiscard, true);
  await lanes.discardCopy(builtinEdit.id);
  await assert.rejects(lanes.readCopy(builtinEdit.id), isCode('lane-not-found'));
  await assert.rejects(lanes.openCopy({ kind: 'edit', name: 'nowhere' }), isCode('lane-not-found'));
});

test('save copies only LANE.md and referenced briefs; extra copy files are ignored and never pending', async t => {
  const { lanes, local, manifestPath } = await setup(t);
  const copy = await withValidNewCopy(lanes, 'subset'); await lanes.writeCopy(copy.id, { path: 'notes.md', content: 'ai notes' });
  const view = await lanes.readCopy(copy.id), saved = await lanes.saveCopy(copy.id), expected = laneFiles('subset');
  assert.equal(view.files['notes.md'], 'ai notes'); assert.equal(view.hash, contentHash({ ...expected, 'notes.md': 'ai notes' }));
  assert.equal(saved.hash, contentHash(expected)); assert.equal(existsSync(join(local, 'subset/notes.md')), false);
  assert.equal((await lanes.list()).find(row => row.name === 'subset')?.pending, undefined); assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).lanes.subset.versions[0].hash, contentHash(expected));
  assert.equal((await lanes.readCopy(copy.id)).baseHash, view.hash); assert.equal(JSON.parse(await readFile(join(local, `_drafts/${copy.id}.json`), 'utf8')).baseHash, view.hash);
});

test('discard refuses a saved copy whose active version does not match the formal directory, but allows switching to an older version', async t => {
  const { lanes, manifestPath } = await setup(t);
  await writeLane(lanes, 'custom', laneFiles('custom'));
  const edit = await lanes.openCopy({ kind: 'edit', name: 'custom' });
  await lanes.writeCopy(edit.id, { path: 'steps/work.md', content: 'second\n' });
  await lanes.saveCopy(edit.id);
  const [v1] = await lanes.versions('custom');
  await lanes.useVersion('custom', v1!.label);
  assert.equal((await lanes.list()).find(row => row.name === 'custom')?.pending, undefined);
  await lanes.discardCopy(edit.id);
  const doc = JSON.parse(await readFile(manifestPath, 'utf8'));
  doc.lanes.custom.versions.push({ label: '20990101.1', hash: contentHash({ ...laneFiles('custom'), 'steps/work.md': 'changed\n' }), savedAt: '2099-01-01T00:00:00Z' });
  doc.lanes.custom.using = '20990101.1';
  await writeFile(manifestPath, JSON.stringify(doc));
  await assert.rejects(lanes.discardCopy(edit.id), (err: unknown) => err instanceof LaneError && err.code === 'lane-conflict' && /待完成保存，请先重新保存或删除/.test(err.message));
});

test('save and remove keep old-name directories owned by another lane', async t => {
  const { lanes, local, manifestPath } = await setup(t);
  await writeLane(lanes, 'keep', laneFiles('keep')); const keepId = JSON.parse(await readFile(manifestPath, 'utf8')).lanes.keep.id;
  await writeLane(lanes, 'moving', laneFiles('moving'));
  const edit = await lanes.openCopy({ kind: 'edit', name: 'moving' }); const metaPath = join(local, `_drafts/${edit.id}.json`);
  await writeFile(metaPath, JSON.stringify({ ...JSON.parse(await readFile(metaPath, 'utf8')), lastSavedName: 'keep' }));
  await lanes.writeCopy(edit.id, { path: 'LANE.md', content: filesWithoutName('moving', 'moved')['LANE.md']! });
  await lanes.saveCopy(edit.id);
  await writeLane(lanes, 'gone', laneFiles('gone'));
  const gone = await lanes.openCopy({ kind: 'edit', name: 'gone' }); const goneMeta = join(local, `_drafts/${gone.id}.json`);
  await writeFile(goneMeta, JSON.stringify({ ...JSON.parse(await readFile(goneMeta, 'utf8')), lastSavedName: 'keep' }));
  await lanes.remove('gone', { ifHash: (await lanes.read('gone')).hash });
  assert.equal(existsSync(join(local, 'keep/LANE.md')), true); assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).lanes.keep.id, keepId);
});

test('a lane copy carrying its own _shared brief wins over the shared root in read, versions, discard, list and validate', async t => {
  const { lanes, local } = await setup(t);
  await mkdir(join(local, '_shared/steps'), { recursive: true });
  await writeFile(join(local, '_shared/steps/sync.md'), 'host shared\n');
  const copy = await withValidNewCopy(lanes, 'local-shared');
  const expected = contentHash(validNewCopyFiles('local-shared'));
  const saved = await lanes.saveCopy(copy.id);
  assert.equal(saved.hash, expected);
  assert.equal(saved.files['_shared/steps/sync.md'], 'sync shared\n');
  const read = await lanes.read('local-shared');
  assert.equal(read.hash, expected);
  assert.equal(read.files['_shared/steps/sync.md'], 'sync shared\n');
  const versions = await lanes.versions('local-shared');
  assert.equal(versions.at(-1)?.hash, expected);
  assert.equal(versions.at(-1)?.current, true);
  const row = (await lanes.list()).find(entry => entry.name === 'local-shared');
  assert.deepEqual([row?.hash, row?.pending], [expected, undefined]);
  assert.equal((await readLaneDirectory(join(local, 'local-shared'))).hash, expected);
  assert.equal((await readLaneDirectory(join(local, '_drafts', copy.id))).files['_shared/steps/sync.md'], 'sync shared\n');
  const edit = await lanes.openCopy({ kind: 'edit', name: 'local-shared' });
  await lanes.writeCopy(edit.id, { path: 'steps/work.md', content: 'changed\n' });
  await lanes.discardCopy(edit.id);
  const reset = await lanes.readCopy(edit.id);
  assert.equal(reset.hash, expected);
  assert.equal(reset.files['_shared/steps/sync.md'], 'sync shared\n');
});

test('readLaneDirectory validates a draft by its LANE.md header and resolves _shared from the custom workflows root', async t => {
  const { local } = await setup(t);
  const shared = laneFiles('shared-check');
  await mkdir(join(local, '_shared/steps'), { recursive: true });
  await writeFile(join(local, '_shared/steps/sync.md'), shared['_shared/steps/sync.md']!);
  const id = 'wf_ffffffffffffffff';
  const dir = join(local, '_drafts', id);
  await mkdir(join(dir, 'steps'), { recursive: true });
  await writeFile(join(dir, 'LANE.md'), shared['LANE.md']!.replace('lane: shared-check', 'lane: draft-name'));
  await writeFile(join(dir, 'steps/work.md'), shared['steps/work.md']!);
  const read = await readLaneDirectory(dir);
  assert.equal(read.header.lane, 'draft-name');
  assert.equal(read.files['_shared/steps/sync.md'], shared['_shared/steps/sync.md']);
  assert.equal(read.pin.source, 'workspace');
  assert.equal(read.versionLabel, shortHash(read.hash));
  const files = { ...shared, 'LANE.md': shared['LANE.md']!.replace('lane: shared-check', 'lane: draft-name') };
  assert.equal(read.hash, contentHash(files));
  await rm(join(dir, 'LANE.md'));
  await assert.rejects(readLaneDirectory(dir), /LANE\.md/);
  await writeFile(join(dir, 'LANE.md'), files['LANE.md']!);
  await rm(join(local, '_shared/steps/sync.md'));
  await assert.rejects(readLaneDirectory(dir), /_shared\/steps\/sync\.md|ENOENT/);
  await writeFile(join(local, '_shared/steps/sync.md'), shared['_shared/steps/sync.md']!);
  assert.equal((await readLaneDirectory(dir)).header.lane, 'draft-name');
  const plain = await temp(t, 'plain-');
  await mkdir(join(plain, 'notes/steps'), { recursive: true });
  await writeFile(join(plain, 'notes/LANE.md'), files['LANE.md']!.replace('lane: draft-name', 'lane: notes'));
  await writeFile(join(plain, 'notes/steps/work.md'), shared['steps/work.md']!);
  await assert.rejects(readLaneDirectory(join(plain, 'notes')), (err: unknown) => String(err).includes(join(plain, '_shared/steps/sync.md')));
});

test('a misspelled key or a done entry no step owes refuses the save; the same lane already saved still reads', async t => {
  const { factory, lanes, local } = await setup(t);
  const good = laneFiles('typo')['LANE.md']!
    .replace('"brief":"steps/work.md"', '"brief":"steps/work.md","owes":["file: notes.md",{"evidence":"fast"}]')
    .replace('steps:', 'done: [{file: notes.md}, "evidence: fast"]\nsteps:');
  const bad = good.replace('steps:', 'max_reworks: 3\nsteps:').replace('"owes"', '"budgets":"1h","owes"').replace('{file: notes.md}', '{handoff: verdict}');
  const wants = [/不认识的键 max_reworks；可用的键：.*max_rework.*done/, /work 有不认识的键 budgets；可用的键：.*budget/, /没有步骤会产出它：handoff:verdict/];

  const copy = await withValidNewCopy(lanes, 'typo');
  const view = await lanes.writeCopy(copy.id, { path: 'LANE.md', content: bad });
  assert.equal(view.errors.length, 3);
  for (const want of wants) {
    assert.ok(view.errors.some(e => want.test(e)), `${want}: ${view.errors.join('\n')}`);
    await assert.rejects(lanes.saveCopy(copy.id), (err: unknown) => isCode('lane-invalid')(err) && want.test(String(err)));
  }
  await lanes.writeCopy(copy.id, { path: 'LANE.md', content: good });
  assert.deepEqual((await lanes.saveCopy(copy.id)).header.done, [{ file: 'notes.md' }, 'evidence: fast']);

  await writeFile(join(local, 'typo/LANE.md'), bad);
  assert.equal((await lanes.read('typo')).header.lane, 'typo');
  assert.equal((await lanes.list()).find(row => row.name === 'typo')?.error, undefined);
  assert.deepEqual((await inspectLanes({ factory, custom: local })).find(row => row.name === 'typo')?.errors, []);
  assert.equal((await lanes.snapshot('typo', join(await temp(t, 'snap-'), 'snapshot'))).header.lane, 'typo');
});

test('two versions with the same content mark only the active one as current, and removing using still recognizes the active version', async t => {
  const { lanes, manifestPath } = await setup(t);
  const copy = await withValidNewCopy(lanes, 'same');
  await lanes.saveCopy(copy.id);
  await lanes.writeCopy(copy.id, { path: 'steps/work.md', content: 'middle\n' });
  await lanes.saveCopy(copy.id);
  await lanes.writeCopy(copy.id, { path: 'steps/work.md', content: 'do same\n' });
  await lanes.saveCopy(copy.id);
  const all = await lanes.versions('same');
  assert.equal(all.length, 3);
  assert.equal(all[0]!.hash, all[2]!.hash);
  assert.deepEqual(all.map(v => Boolean(v.current)), [false, false, true]);

  await lanes.useVersion('same', all[0]!.label);
  assert.deepEqual((await lanes.versions('same')).map(v => Boolean(v.current)), [true, false, false]);
  assert.equal((await lanes.read('same')).versionLabel, all[0]!.label);

  const doc = JSON.parse(await readFile(manifestPath, 'utf8'));
  delete doc.lanes.same.using;
  await writeFile(manifestPath, JSON.stringify(doc));
  assert.equal((await lanes.read('same')).versionLabel, all[2]!.label);
  assert.equal((await lanes.list()).find(row => row.name === 'same')?.versionLabel, all[2]!.label);
  assert.deepEqual((await lanes.versions('same')).map(v => Boolean(v.current)), [false, false, true]);
});

test('crashes right after manifest update on overwrite and new-version save recover cleanly on rerun with no extra version', async t => {
  const { factory, lanes, local, manifestPath } = await setup(t);
  const edit = await lanes.openCopy({ kind: 'edit', name: 'alpha' });
  await lanes.writeCopy(edit.id, { path: 'steps/work.md', content: 'v1\n' });
  await lanes.saveCopy(edit.id);
  const [v1] = await lanes.versions('alpha');

  await lanes.writeCopy(edit.id, { path: 'steps/work.md', content: 'v1 overwritten\n' });
  const root = join(import.meta.dirname, '../../..');
  const overwriteCode = "import { workflow } from '@polyforge/workflow/host'; const [f, c, id] = process.argv.slice(1); await workflow({ factory: f, custom: c }).lanes.saveCopy(id, { overwrite: true });";
  const crash1 = spawnSync(process.execPath, ['--conditions=source', '--input-type=module', '-e', overwriteCode, factory, local, edit.id], {
    cwd: root, encoding: 'utf8', env: { ...process.env, PF_CRASH_AT: 'lane.version-appended' },
  });
  assert.equal(crash1.signal, 'SIGKILL', crash1.stderr);
  assert.equal((await lanes.list()).find(row => row.name === 'alpha')?.pending, true);
  assert.equal((await lanes.readCopy(edit.id)).moved, undefined);
  const rerun1 = await lanes.saveCopy(edit.id, { overwrite: true });
  assert.equal(rerun1.files['steps/work.md'], 'v1 overwritten\n');
  assert.equal(rerun1.versionLabel, v1!.label);
  assert.equal((await lanes.versions('alpha')).length, 1);
  assert.equal((await lanes.list()).find(row => row.name === 'alpha')?.pending, undefined);

  await lanes.writeCopy(edit.id, { path: 'steps/work.md', content: 'v2\n' });
  const newCode = "import { workflow } from '@polyforge/workflow/host'; const [f, c, id] = process.argv.slice(1); await workflow({ factory: f, custom: c }).lanes.saveCopy(id);";
  const crash2 = spawnSync(process.execPath, ['--conditions=source', '--input-type=module', '-e', newCode, factory, local, edit.id], {
    cwd: root, encoding: 'utf8', env: { ...process.env, PF_CRASH_AT: 'lane.version-appended' },
  });
  assert.equal(crash2.signal, 'SIGKILL', crash2.stderr);
  assert.equal((await lanes.list()).find(row => row.name === 'alpha')?.pending, true);
  assert.equal((await lanes.readCopy(edit.id)).moved, undefined);
  const rerun2 = await lanes.saveCopy(edit.id);
  assert.equal(rerun2.files['steps/work.md'], 'v2\n');
  assert.equal((await lanes.versions('alpha')).length, 2);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).lanes.alpha.using, rerun2.versionLabel);
});

test('switching versions records unrecorded content first, refuses unreadable directories, and updates untouched edit copies', async t => {
  const { factory, lanes, local } = await setup(t);
  const handmade = laneFiles('alpha', true, ' hand');
  for (const [path, body] of Object.entries(handmade)) {
    await mkdir(join(local, 'alpha', path, '..'), { recursive: true });
    await writeFile(join(local, 'alpha', path), body);
  }
  await lanes.useVersion('alpha');
  const recorded = await lanes.versions('alpha');
  assert.equal(recorded.length, 1);
  assert.equal((await lanes.versionContent('alpha', recorded[0]!.label)).files['steps/work.md'], handmade['steps/work.md']);

  await lanes.useVersion('alpha', recorded[0]!.label);
  const edit = await lanes.openCopy({ kind: 'edit', name: 'alpha' });
  await lanes.writeCopy(edit.id, { path: 'steps/work.md', content: 'v2\n' });
  await lanes.saveCopy(edit.id);
  const [v1, v2] = await lanes.versions('alpha');
  await lanes.useVersion('alpha', v1!.label);
  const refreshed = await lanes.openCopy({ kind: 'edit', name: 'alpha' });
  assert.equal(refreshed.files['steps/work.md'], handmade['steps/work.md']);
  assert.equal(refreshed.began, v1!.label);
  assert.equal(refreshed.canOverwrite, true);

  await lanes.writeCopy(refreshed.id, { path: 'steps/work.md', content: 'dirty edit\n' });
  await lanes.useVersion('alpha', v2!.label);
  const keptDirty = await lanes.openCopy({ kind: 'edit', name: 'alpha' });
  assert.equal(keptDirty.files['steps/work.md'], 'dirty edit\n');
  assert.equal(keptDirty.moved, true);
  assert.equal(keptDirty.canOverwrite, false);
  await assert.rejects(lanes.saveCopy(keptDirty.id, { overwrite: true }), isCode('lane-conflict'));
  const savedNew = await lanes.saveCopy(keptDirty.id);
  assert.equal((await lanes.versions('alpha')).length, 3);
  assert.equal(savedNew.files['steps/work.md'], 'dirty edit\n');

  await writeFile(join(local, 'alpha/LANE.md'), 'broken');
  await assert.rejects(lanes.useVersion('alpha'), isCode('lane-conflict'));
  await writeFile(join(local, 'alpha/LANE.md'), handmade['LANE.md']!);
  await lanes.useVersion('alpha');
  const officialEdit = await lanes.openCopy({ kind: 'edit', name: 'alpha' });
  await writeFile(join(factory, 'alpha/steps/work.md'), 'upgraded official\n');
  const upgradedCopy = await lanes.openCopy({ kind: 'edit', name: 'alpha' });
  assert.equal(upgradedCopy.files['steps/work.md'], 'upgraded official\n');
});

test('version labels use the host timezone date instead of UTC', () => {
  const prev = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  try {
    assert.equal(nextVersionLabel([], new Date('2026-12-31T20:00:00Z')), '20270101.1');
    assert.equal(
      nextVersionLabel([{ label: '20270101.1', hash: 'sha256:' + '1'.repeat(64), savedAt: '2026-12-31T20:00:00Z' }], new Date('2026-12-31T21:00:00Z')),
      '20270101.2',
    );
  } finally {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  }
});

test('saveCopy refuses a stale ifHash without writing the other window edit to the formal lane', async t => {
  const { lanes } = await setup(t);
  const copy = await lanes.openCopy({ kind: 'new', name: 'team-flow' });
  for (const [path, content] of Object.entries(laneFiles('team-flow'))) {
    await lanes.writeCopy(copy.id, { path, content });
  }
  await lanes.saveCopy(copy.id);

  const edit = await lanes.openCopy({ kind: 'edit', name: 'team-flow' });
  const winA = await lanes.writeCopy(edit.id, { path: 'steps/work.md', content: 'from window A\n' });
  const winB = await lanes.writeCopy(edit.id, { path: 'steps/work.md', content: 'from window B\n', ifHash: winA.hash });

  await assert.rejects(
    lanes.saveCopy(edit.id, { overwrite: true, ifHash: winA.hash }),
    isCode('lane-conflict'),
  );
  assert.equal((await lanes.read('team-flow')).files['steps/work.md'], laneFiles('team-flow')['steps/work.md']);

  const saved = await lanes.saveCopy(edit.id, { overwrite: true, ifHash: winB.hash });
  assert.equal(saved.files['steps/work.md'], 'from window B\n');
});
