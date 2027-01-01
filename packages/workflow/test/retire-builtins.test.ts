import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { workflow, type LaneSessionPort } from '../index.ts';
import { makeFactory, temp, writeFactoryLane } from './write-lane.ts';

function fakeSessions(initial: string[] = []) {
  const archived: string[] = [];
  let bound = [...initial];
  const port: LaneSessionPort = {
    busy: () => false,
    async close() {},
    async archive(id) { archived.push(id); bound = bound.filter(item => item !== id); },
    async list() { return [...bound]; },
  };
  return { port, archived, setBound(ids: string[]) { bound = [...ids]; } };
}

test('retiring built-in workflows backs up lanes.json once, keeps customized active lanes, drops reverted or untouched entries, and converts edited drafts', async t => {
  const oldFactory = await makeFactory(t, ['develop', 'epic', 'integrate', 'release']);
  const newFactory = await makeFactory(t, ['develop']);
  const custom = join(await temp(t, 'host-'), 'custom-workflows');
  const sessions = fakeSessions();

  const oldLanes = workflow({ factory: oldFactory, custom, sessions: sessions.port }).lanes;

  const epicEdit = await oldLanes.openCopy({ kind: 'edit', name: 'epic' });
  await oldLanes.writeCopy(epicEdit.id, { path: 'steps/work.md', content: 'custom epic v1\n' });
  await oldLanes.saveCopy(epicEdit.id);
  const epicUntouched = await oldLanes.openCopy({ kind: 'edit', name: 'epic' });

  const integrateEdit = await oldLanes.openCopy({ kind: 'edit', name: 'integrate' });
  await oldLanes.writeCopy(integrateEdit.id, { path: 'steps/work.md', content: 'custom integrate v1\n' });
  await oldLanes.saveCopy(integrateEdit.id);
  await oldLanes.useVersion('integrate');
  await oldLanes.discardCopy(integrateEdit.id);

  const releaseEdit = await oldLanes.openCopy({ kind: 'edit', name: 'release' });
  await oldLanes.writeCopy(releaseEdit.id, { path: 'steps/work.md', content: 'edited release draft\n' });

  sessions.setBound([epicUntouched.id, integrateEdit.id, releaseEdit.id]);

  const manifestPath = join(custom, '_versions/lanes.json');
  const backupPath = `${manifestPath}.bak`;
  const beforeBytes = await readFile(manifestPath, 'utf8');
  assert.equal(existsSync(backupPath), false);

  const newLanes = workflow({ factory: newFactory, custom, sessions: sessions.port }).lanes;
  await newLanes.reconcile();

  assert.equal(existsSync(backupPath), true);
  assert.equal(await readFile(backupPath, 'utf8'), beforeBytes);

  const listed = await newLanes.list();
  assert.deepEqual(listed.map(row => row.name), ['develop', 'epic']);
  const epicRow = listed.find(row => row.name === 'epic')!;
  assert.equal(epicRow.builtin, false);
  assert.equal(epicRow.customized, undefined);
  assert.equal(epicRow.pending, undefined);
  assert.equal((await newLanes.versions('epic')).length, 1);

  const afterDoc = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(afterDoc.lanes.epic.seen, undefined);
  assert.equal('integrate' in afterDoc.lanes, false);
  assert.equal('release' in afterDoc.lanes, false);

  const copies = await newLanes.listCopies();
  assert.deepEqual(copies.map(row => row.id), [releaseEdit.id]);
  const converted = await newLanes.readCopy(releaseEdit.id);
  assert.equal(converted.kind, 'new');
  assert.equal(converted.lastSavedName, undefined);
  assert.equal(converted.began, undefined);
  assert.equal(converted.files['steps/work.md'], 'edited release draft\n');
  assert.equal(existsSync(join(custom, `_drafts/${epicUntouched.id}.json`)), false);
  assert.equal(sessions.archived.includes(integrateEdit.id), true);
  assert.equal(sessions.archived.includes(releaseEdit.id), false);

  const savedRelease = await newLanes.saveCopy(releaseEdit.id);
  assert.equal(savedRelease.header.lane, 'release');
  assert.equal(savedRelease.builtin, false);
  assert.equal((await newLanes.list()).some(row => row.name === 'release' && !row.builtin), true);
});

test('a customized retired built-in keeps its modified draft as an edit copy, and an untouched draft on a removed built-in is dropped', async t => {
  const oldFactory = await makeFactory(t, ['develop', 'epic', 'release']);
  const newFactory = await makeFactory(t, ['develop']);
  const custom = join(await temp(t, 'host-'), 'custom-workflows');
  const sessions = fakeSessions();

  const oldLanes = workflow({ factory: oldFactory, custom, sessions: sessions.port }).lanes;
  const epicEdit = await oldLanes.openCopy({ kind: 'edit', name: 'epic' });
  await oldLanes.writeCopy(epicEdit.id, { path: 'steps/work.md', content: 'custom epic v1\n' });
  await oldLanes.saveCopy(epicEdit.id);
  await oldLanes.writeCopy(epicEdit.id, { path: 'steps/work.md', content: 'custom epic v2 draft\n' });

  const releaseUntouched = await oldLanes.openCopy({ kind: 'edit', name: 'release' });
  sessions.setBound([epicEdit.id, releaseUntouched.id]);

  const newLanes = workflow({ factory: newFactory, custom, sessions: sessions.port }).lanes;
  await newLanes.reconcile();

  const copies = await newLanes.listCopies();
  assert.deepEqual(copies.map(row => row.id), [epicEdit.id]);
  const draft = await newLanes.readCopy(epicEdit.id);
  assert.equal(draft.kind, 'edit');
  assert.equal(draft.lastSavedName, 'epic');
  assert.equal(draft.builtin, undefined);
  assert.equal(sessions.archived.includes(releaseUntouched.id), true);

  const saved = await newLanes.saveCopy(epicEdit.id);
  assert.equal(saved.files['steps/work.md'], 'custom epic v2 draft\n');
  assert.equal((await newLanes.versions('epic')).length, 2);
});

test('rolling back to the old version and upgrading again preserves the first backup and cleans re-created retired entries without disturbing new custom lanes', async t => {
  const oldFactory = await makeFactory(t, ['develop', 'epic', 'integrate', 'release']);
  const newFactory = await makeFactory(t, ['develop']);
  const custom = join(await temp(t, 'host-'), 'custom-workflows');

  const oldLanes = workflow({ factory: oldFactory, custom }).lanes;
  const epicEdit = await oldLanes.openCopy({ kind: 'edit', name: 'epic' });
  await oldLanes.writeCopy(epicEdit.id, { path: 'steps/work.md', content: 'epic custom\n' });
  await oldLanes.saveCopy(epicEdit.id);
  await oldLanes.discardCopy(epicEdit.id);

  const manifestPath = join(custom, '_versions/lanes.json');
  const backupPath = `${manifestPath}.bak`;
  const firstBackup = await readFile(manifestPath, 'utf8');

  const newLanes = workflow({ factory: newFactory, custom }).lanes;
  await newLanes.reconcile();
  assert.equal(await readFile(backupPath, 'utf8'), firstBackup);

  const freshEdit = await newLanes.openCopy({ kind: 'edit', name: 'epic' });
  await newLanes.reconcile();
  assert.equal((await newLanes.listCopies()).some(row => row.id === freshEdit.id), true);
  await newLanes.discardCopy(freshEdit.id);

  await oldLanes.reconcile();
  const rolledEpic = (await oldLanes.list()).find(row => row.name === 'epic')!;
  assert.equal(rolledEpic.customized, true);
  const rolledIntegrate = await oldLanes.openCopy({ kind: 'edit', name: 'integrate' });
  await oldLanes.writeCopy(rolledIntegrate.id, { path: 'steps/work.md', content: 're-added integrate\n' });
  await oldLanes.saveCopy(rolledIntegrate.id);
  await oldLanes.useVersion('integrate');
  await oldLanes.discardCopy(rolledIntegrate.id);
  const rolledRelease = await oldLanes.openCopy({ kind: 'edit', name: 'release' });
  await oldLanes.writeCopy(rolledRelease.id, { path: 'steps/work.md', content: 'draft after rollback\n' });

  await newLanes.reconcile();
  assert.equal(await readFile(backupPath, 'utf8'), firstBackup);
  assert.deepEqual((await newLanes.list()).map(row => row.name), ['develop', 'epic']);
  const doc = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal('integrate' in doc.lanes, false);
  assert.equal('release' in doc.lanes, false);
  const converted = await newLanes.readCopy(rolledRelease.id);
  assert.equal(converted.kind, 'new');
  await newLanes.discardCopy(rolledRelease.id);
  assert.equal((await newLanes.listCopies()).some(row => row.id === rolledRelease.id), false);
});

test('a fresh host with no retired entries creates no backup, and an AIHub-installed workflow of the same name is kept intact', async t => {
  const newFactory = await makeFactory(t, ['develop']);
  const custom = join(await temp(t, 'host-'), 'custom-workflows');
  const { lanes, shares } = workflow({ factory: newFactory, custom });
  await lanes.reconcile();
  assert.equal(existsSync(join(custom, '_versions/lanes.json.bak')), false);

  const sharedFactory = await temp(t, 'shared-');
  await writeFactoryLane(sharedFactory, 'epic');
  const sharedLanes = workflow({ factory: sharedFactory, custom: join(await temp(t, 's-'), 'custom') }).lanes;
  const read = await sharedLanes.read('epic');
  await shares.install({
    content: { files: read.files },
    origin: { hub: 'team', user: 'u1', item: 'epic', by: 'alice', version: '20270101.1', at: '2027-01-01T00:00:00Z', hash: 'h1' },
  });
  await lanes.reconcile();
  assert.equal(existsSync(join(custom, '_versions/lanes.json.bak')), false);
  const listed = (await lanes.list()).find(row => row.name === 'epic');
  assert.equal(listed?.origin?.hub, 'team');
  await rm(sharedFactory, { recursive: true, force: true });
});
