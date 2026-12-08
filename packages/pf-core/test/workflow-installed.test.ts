// A host's installed lanes: <data-dir>/workflows/, filled from the Bundle's factory lanes at every station start.
// A lane the owner never touched follows the release; an edited one stays and is flagged; the owner's own lanes and
// the lanes a release stopped shipping are kept.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildOfficialSet, InstalledFile, installedState, isFactorySource, keepMine, laneDirHash, OfficialFile, readInstalled, removeInstalled, restoreFactory,
  saveInstalled, syncInstalled,
  type OfficialSet,
} from '../src/workflow/index.ts';

const T = { timeout: 30_000 };

function tmp(): string {
  const d = fs.mkdtempSync(join(tmpdir(), 'installed-'));
  test.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function write(file: string, text: string, mode = 0o644): void {
  fs.mkdirSync(join(file, '..'), { recursive: true });
  fs.writeFileSync(file, text, { mode });
}

/** A Bundle's workflows dir for release: the lanes (name → workflow.yaml text), a shared tree and the official set. */
function factory(root: string, release: string, lanes: Record<string, string>, previous: OfficialSet | null = null): OfficialSet {
  fs.rmSync(root, { recursive: true, force: true });
  for (const [name, yaml] of Object.entries(lanes)) {
    write(join(root, name, 'workflow.yaml'), yaml);
    write(join(root, name, 'scripts', 'run.sh'), '#!/bin/sh\n', 0o755);
  }
  write(join(root, '_shared', 'steps', 'work.md'), `shared of ${release}\n`);
  const set = buildOfficialSet(root, release, previous);
  write(join(root, OfficialFile), JSON.stringify(set));
  return set;
}

test('a first sync installs every factory lane and the host-owned trees', T, () => {
  const d = tmp();
  const src = join(d, 'bundle');
  const local = join(d, 'data', 'workflows');
  factory(src, '0.3.0-a', { develop: 'name: develop\n', micro: 'name: micro\n' });
  assert.ok(isFactorySource(src));
  assert.ok(!isFactorySource(local));
  syncInstalled(src, local);
  assert.equal(laneDirHash(join(local, 'develop')), laneDirHash(join(src, 'develop')));
  assert.equal(fs.statSync(join(local, 'micro', 'scripts', 'run.sh')).mode & 0o100, 0o100, 'a script stays executable');
  assert.equal(fs.readFileSync(join(local, '_shared', 'steps', 'work.md'), 'utf8'), 'shared of 0.3.0-a\n');
  assert.ok(fs.existsSync(join(local, OfficialFile)));
  const st = readInstalled(local);
  assert.equal(st.release, '0.3.0-a');
  assert.deepEqual(Object.keys(st.lanes).sort(), ['develop', 'micro']);
  assert.equal(st.lanes['micro']!.origin, 'factory');
  assert.deepEqual(installedState(local).map((r) => [r.name, r.state]), [['develop', 'factory'], ['micro', 'factory']]);
});

test('an upgrade replaces an untouched lane, keeps an edited one flagged, keeps the owner\'s and the retired lanes', T, () => {
  const d = tmp();
  const src = join(d, 'bundle');
  const local = join(d, 'workflows');
  const v1 = factory(src, '0.3.0-a', { develop: 'name: develop\n', micro: 'name: micro\n', old: 'name: old\n' });
  syncInstalled(src, local);
  write(join(local, 'micro', 'workflow.yaml'), 'name: micro\n# mine\n');
  const mine = laneDirHash(join(local, 'micro'));
  write(join(local, 'mine', 'workflow.yaml'), 'name: mine\n');
  write(join(local, '_shared', 'steps', 'stray.md'), 'x\n');
  factory(src, '0.3.0-b', { develop: 'name: develop\n# v2\n', micro: 'name: micro\n# v2\n' }, v1);
  syncInstalled(src, local);
  assert.equal(laneDirHash(join(local, 'develop')), laneDirHash(join(src, 'develop')), 'untouched: the new release');
  assert.equal(laneDirHash(join(local, 'micro')), mine, 'edited: kept');
  assert.ok(!fs.existsSync(join(local, '_shared', 'steps', 'stray.md')), 'the shared tree is the release\'s, whole');
  const rows = new Map(installedState(local).map((r) => [r.name, r]));
  assert.equal(rows.get('develop')!.state, 'factory');
  assert.equal(rows.get('micro')!.state, 'update');
  assert.equal(rows.get('micro')!.update, laneDirHash(join(src, 'micro')));
  assert.equal(rows.get('mine')!.state, 'user');
  assert.equal(rows.get('old')!.state, 'retired');
  assert.ok(fs.existsSync(join(local, 'old', 'workflow.yaml')));
  // a sync again changes nothing
  syncInstalled(src, local);
  assert.equal(laneDirHash(join(local, 'micro')), mine);
  assert.equal(installedState(local).find((r) => r.name === 'micro')!.state, 'update');
});

test('a lane whose content an earlier release shipped counts as untouched (no record of the last install)', T, () => {
  const d = tmp();
  const src = join(d, 'bundle');
  const local = join(d, 'workflows');
  const v1 = factory(src, '0.3.0-a', { micro: 'name: micro\n' });
  syncInstalled(src, local);
  fs.rmSync(join(local, InstalledFile));
  factory(src, '0.3.0-b', { micro: 'name: micro\n# v2\n' }, v1);
  syncInstalled(src, local);
  assert.equal(laneDirHash(join(local, 'micro')), laneDirHash(join(src, 'micro')));
});

test('keep mine clears the flag until the next release; restore puts the factory lane back', T, () => {
  const d = tmp();
  const src = join(d, 'bundle');
  const local = join(d, 'workflows');
  const v1 = factory(src, '0.3.0-a', { micro: 'name: micro\n' });
  syncInstalled(src, local);
  write(join(local, 'micro', 'workflow.yaml'), 'name: micro\n# mine\n');
  const v2 = factory(src, '0.3.0-b', { micro: 'name: micro\n# v2\n' }, v1);
  syncInstalled(src, local);
  keepMine(local, 'micro');
  assert.equal(installedState(local)[0]!.state, 'modified');
  syncInstalled(src, local);
  assert.equal(installedState(local)[0]!.state, 'modified', 'the same release does not flag it again');
  factory(src, '0.3.0-c', { micro: 'name: micro\n# v3\n' }, v2);
  syncInstalled(src, local);
  assert.equal(installedState(local)[0]!.state, 'update', 'a newer release does');
  restoreFactory(src, local, 'micro');
  assert.equal(laneDirHash(join(local, 'micro')), laneDirHash(join(src, 'micro')));
  assert.equal(installedState(local)[0]!.state, 'factory');
  assert.throws(() => keepMine(local, 'nope'), /no installed lane nope/);
  write(join(local, 'mine', 'workflow.yaml'), 'name: mine\n');
  assert.throws(() => restoreFactory(src, local, 'mine'), /not a factory lane/);
});

test('a sync cut short leaves only .tmp- entries: the next one removes them and ends where a whole one would', T, () => {
  const d = tmp();
  const src = join(d, 'bundle');
  const local = join(d, 'workflows');
  factory(src, '0.3.0-a', { develop: 'name: develop\n', micro: 'name: micro\n' });
  syncInstalled(src, local);
  const want = installedState(local);
  // what a kill -9 between the copy and the swap of micro leaves behind
  fs.renameSync(join(local, 'micro'), join(local, '.tmp-old-micro-1'));
  fs.cpSync(join(src, 'micro'), join(local, '.tmp-micro-2'), { recursive: true });
  syncInstalled(src, local);
  assert.deepEqual(fs.readdirSync(local).filter((n) => n.startsWith('.tmp-')), []);
  assert.deepEqual(installedState(local), want);
});

test('a dev checkout is no factory source; a broken record is read as none', T, () => {
  const d = tmp();
  const src = join(d, 'bundle');
  const local = join(d, 'workflows');
  factory(src, '0.3.0-a', { micro: 'name: micro\n' });
  fs.rmSync(join(src, OfficialFile));
  assert.ok(!isFactorySource(src));
  assert.throws(() => syncInstalled(src, local), /not a factory lane set/);
  factory(src, '0.3.0-a', { micro: 'name: micro\n' });
  syncInstalled(src, local);
  fs.writeFileSync(join(local, InstalledFile), '{broken');
  assert.deepEqual(readInstalled(local).lanes, {});
  syncInstalled(src, local);
  assert.equal(installedState(local)[0]!.state, 'factory');
});

test('the butler\'s handbook syncs as a lane does: an edit stays and is flagged, an untouched one follows, restore resets it', T, () => {
  const d = tmp();
  const src = join(d, 'bundle');
  const local = join(d, 'workflows');
  const handbook = (root: string) => join(root, '_butler', 'handbook.md');
  const v1 = factory(src, '0.3.0-a', { micro: 'name: micro\n' });
  write(handbook(src), 'handbook a\n');
  syncInstalled(src, local);
  assert.equal(fs.readFileSync(handbook(local), 'utf8'), 'handbook a\n');
  assert.equal(installedState(local).find((r) => r.name === '_butler')!.state, 'factory');
  // untouched: the next release's handbook replaces it
  const v2 = factory(src, '0.3.0-b', { micro: 'name: micro\n' }, v1);
  write(handbook(src), 'handbook b\n');
  syncInstalled(src, local);
  assert.equal(fs.readFileSync(handbook(local), 'utf8'), 'handbook b\n');
  // edited: kept through the next release, flagged, restorable
  write(handbook(local), 'handbook b, the owner\'s\n');
  factory(src, '0.3.0-c', { micro: 'name: micro\n' }, v2);
  write(handbook(src), 'handbook c\n');
  syncInstalled(src, local);
  assert.equal(fs.readFileSync(handbook(local), 'utf8'), 'handbook b, the owner\'s\n');
  const row = installedState(local).find((r) => r.name === '_butler')!;
  assert.equal(row.state, 'update');
  assert.equal(row.update, laneDirHash(join(src, '_butler')));
  restoreFactory(src, local, '_butler');
  assert.equal(fs.readFileSync(handbook(local), 'utf8'), 'handbook c\n');
  // a release without the handbook keeps the host's copy
  factory(src, '0.3.0-d', { micro: 'name: micro\n' });
  syncInstalled(src, local);
  assert.ok(fs.existsSync(handbook(local)));
  assert.equal(installedState(local).find((r) => r.name === '_butler')!.state, 'retired');
});

test('a page save puts a lane in place: a new name is the owner\'s own, a factory lane saved over stays factory and reads modified', T, () => {
  const d = tmp();
  const src = join(d, 'bundle');
  const local = join(d, 'workflows');
  factory(src, '0.3.0-a', { micro: 'name: micro\n' });
  syncInstalled(src, local);
  const draft = join(d, 'draft');
  write(join(draft, 'micro', 'workflow.yaml'), 'name: micro\n# edited\n');
  write(join(draft, 'notes', 'workflow.yaml'), 'name: notes\n');
  saveInstalled(join(draft, 'micro'), local, 'micro');
  saveInstalled(join(draft, 'notes'), local, 'notes');
  assert.equal(fs.readFileSync(join(local, 'micro', 'workflow.yaml'), 'utf8'), 'name: micro\n# edited\n');
  assert.equal(fs.existsSync(join(local, 'micro', 'scripts')), false, 'the saved lane is the draft\'s files only');
  assert.deepEqual(installedState(local).map((r) => [r.name, r.origin, r.state]), [['micro', 'factory', 'modified'], ['notes', 'user', 'user']]);
  assert.deepEqual(fs.readdirSync(local).filter((n) => n.startsWith('.tmp-')), []);
});

test('only the owner\'s own lanes and retired factory lanes are removed; a shipped factory lane is restored instead', T, () => {
  const d = tmp();
  const src = join(d, 'bundle');
  const local = join(d, 'workflows');
  const v1 = factory(src, '0.3.0-a', { micro: 'name: micro\n', old: 'name: old\n' });
  syncInstalled(src, local);
  write(join(d, 'draft', 'notes', 'workflow.yaml'), 'name: notes\n');
  saveInstalled(join(d, 'draft', 'notes'), local, 'notes');
  assert.throws(() => removeInstalled(local, 'micro'), /micro is a factory lane: restore it instead/);
  removeInstalled(local, 'notes');
  assert.equal(fs.existsSync(join(local, 'notes')), false);
  assert.equal(readInstalled(local).lanes['notes'], undefined);
  assert.throws(() => removeInstalled(local, 'notes'), /no installed lane notes/);
  factory(src, '0.3.0-b', { micro: 'name: micro\n' }, v1);
  syncInstalled(src, local);
  assert.equal(installedState(local).find((r) => r.name === 'old')!.state, 'retired');
  removeInstalled(local, 'old');
  assert.deepEqual(installedState(local).map((r) => r.name), ['micro']);
});
