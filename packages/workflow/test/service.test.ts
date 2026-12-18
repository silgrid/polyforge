import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rename, rm, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  contentHash, initializeWorkspace, inspectLanes, readLaneDirectory, shortHash, workflow, LaneError, type LaneFiles, type LaneRegistry,
} from '../index.ts';

const realFactory = join(import.meta.dirname, '../../../workflows');

type Lanes = ReturnType<typeof workflow>['lanes'];
const laneCode = (code: string) => (err: unknown) => err instanceof LaneError && err.code === code;
async function expectedInstall(lanes: Lanes, name: string, expect: 'installed' | 'absent', ifHash?: string) {
  const seed = (await lanes.seeds()).find(s => s.name === name);
  assert.ok(seed, `seed ${name}`);
  return { seedHash: seed.hash, expect, ...(ifHash ? { ifHash } : {}) };
}

async function temp(t: { after(fn: () => unknown): void }, prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function laneFiles(name: string, shared = true, extra = ''): LaneFiles {
  const steps = [
    { id: 'work', run: 'session', brief: 'steps/work.md' },
    ...(shared ? [{ id: 'sync', run: 'tool:sync', brief: '_shared/steps/sync.md' }] : []),
  ];
  return {
    'LANE.md': `---\nformat: 1\nlane: ${name}\nsummary: lane ${name}\nsteps: ${JSON.stringify(steps)}\n---\nwork ${name}${extra}\n`,
    'steps/work.md': `do ${name}${extra}\n`,
    ...(shared ? { '_shared/steps/sync.md': `sync shared${extra}\n` } : {}),
  };
}

async function makeFactory(t: { after(fn: () => unknown): void }, names = ['alpha', 'beta']) {
  const factory = await temp(t, 'factory-');
  for (const name of names) {
    const files = laneFiles(name);
    for (const [path, body] of Object.entries(files)) {
      const dest = join(factory, path.startsWith('_shared/') ? path : join(name, path));
      await mkdir(join(dest, '..'), { recursive: true });
      await writeFile(dest, body);
    }
  }
  return factory;
}

async function writeFactoryLane(factory: string, name: string, shared = true, extra = '') {
  const files = laneFiles(name, shared, extra);
  for (const [path, body] of Object.entries(files)) {
    const dest = join(factory, path.startsWith('_shared/') ? path : join(name, path));
    await mkdir(join(dest, '..'), { recursive: true });
    await writeFile(dest, body);
  }
  return files;
}

function memoryRegistry(files: Record<string, LaneFiles[]>) {
  const calls: { list: number; archive: string[]; publish: string[]; install: string[] } = { list: 0, archive: [], publish: [], install: [] };
  let failInstall = false;
  const registry: LaneRegistry = {
    async list() { calls.list++; return Object.entries(files).flatMap(([name, versions]) => versions.map((_, i) => ({ name, version: i + 1 }))); },
    async archive(name, version) {
      calls.archive.push(`${name}@${version}`);
      const row = files[name]?.[version - 1];
      if (!row) throw new Error(`missing archive ${name}@${version}`);
      return { ...row };
    },
    async publish(name, copy) { calls.publish.push(name); (files[name] ??= []).push({ ...copy }); return { name, version: files[name].length }; },
    async install(name, version) {
      calls.install.push(`${name}@${version}`);
      if (failInstall) { failInstall = false; throw new Error('project registry offline'); }
    },
  };
  return { registry, calls, failInstall: (value: boolean) => { failInstall = value; } };
}

test('all factory definitions materialize on initialize with shared briefs and an atomic manifest', async t => {
  const workspace = await temp(t, 'factory-');
  const manifest = await initializeWorkspace(realFactory, workspace);
  const names = (await readdir(realFactory, { withFileTypes: true })).filter(d => d.isDirectory() && !d.name.startsWith('_')).map(d => d.name).sort();
  assert.equal(names.length, 6);
  assert.deepEqual(Object.keys(manifest.builtins).sort(), names);
  for (const name of names) assert.equal(manifest.builtins[name]!.state, 'installed');
  const { lanes } = workflow({ workspace, factory: realFactory, version: 1 });
  const list = await lanes.list();
  assert.deepEqual(list.map(l => l.name), names);
  for (const row of list) {
    assert.equal(row.builtin, true);
    assert.equal(row.readonly, true);
    assert.equal(row.source, 'factory');
    assert.equal(row.version, 1);
    assert.ok(row.hash && row.versionLabel && row.header);
  }
  for (const name of names) {
    const dest = join(workspace, 'snapshot', name);
    const { header } = await lanes.snapshot(name, dest);
    assert.equal(header.lane, name);
    for (const { brief } of header.steps) if (brief) assert.ok((await readFile(join(dest, brief), 'utf8')).trim());
  }
  const dev = await lanes.read('develop');
  assert.ok(dev.files['_shared/steps/review.md']);
  const raw = JSON.parse(await readFile(join(workspace, '.polyforge/workflows/_installed/manifest.json'), 'utf8'));
  assert.equal(raw.format, 1);
  const entries = await readdir(join(workspace, '.polyforge/workflows/_installed/content'));
  assert.equal(entries.filter(n => !n.startsWith('.')).length, names.length);
  assert.deepEqual((await readdir(join(workspace, '.polyforge/workflows/_installed'))).filter(n => n.includes('.tmp')), []);
});

test('handbook stays editable locally; initialization is idempotent and never republishes over an existing manifest', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'workspace-');
  const root = await temp(t, 'handbook-');
  await mkdir(join(root, '_butler'), { recursive: true });
  await writeFile(join(root, '_butler/handbook.md'), 'factory');
  const { handbook } = workflow({ workspace: root, factory: root, version: 1 });
  assert.equal(await handbook.read(), 'factory');
  await handbook.write('custom');
  assert.equal(await handbook.read(), 'custom');
  await handbook.reset();
  assert.equal(await handbook.read(), 'factory');

  await initializeWorkspace(factory, workspace);
  const before = await readFile(join(workspace, '.polyforge/workflows/_installed/manifest.json'), 'utf8');
  await writeFile(join(factory, 'alpha', 'LANE.md'), laneFiles('alpha', true, ' v2')['LANE.md']!);
  await initializeWorkspace(factory, workspace);
  assert.equal(await readFile(join(workspace, '.polyforge/workflows/_installed/manifest.json'), 'utf8'), before);
  const { lanes } = workflow({ workspace, factory, version: 1 });
  const alphaMd = (await lanes.read('alpha')).files['LANE.md']!;
  assert.doesNotMatch(alphaMd, /v2/);
  assert.match(alphaMd, /work alpha/);
});

test('uninitialized workspaces: pure reads and directory validation never write or fall back to package files', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'uninit-');
  const { lanes } = workflow({ workspace, factory, version: 1 });
  const inspected = await inspectLanes(factory, workspace);
  assert.equal(inspected.state, 'uninitialized');
  assert.deepEqual([...inspected], []);
  const seeds = await lanes.seeds();
  assert.deepEqual(seeds.map(s => [s.name, s.status]), [['alpha', 'available'], ['beta', 'available']]);
  assert.deepEqual(await lanes.list(), []);
  await assert.rejects(lanes.read('alpha'), (err: unknown) => err instanceof LaneError && err.code === 'lane-not-found');
  assert.equal(existsSync(join(workspace, '.polyforge')), false);
  // Package directory validation and explicit directory reads do not initialize the workspace.
  const packageRead = await readLaneDirectory(join(factory, 'alpha'));
  assert.equal(packageRead.header.lane, 'alpha');
  assert.equal(packageRead.pin.source, 'factory');
  assert.equal(packageRead.pin.version, 1);
  assert.equal(existsSync(join(workspace, '.polyforge')), false);
  assert.equal(existsSync(join(factory, '.polyforge')), false);
  // An empty manifest is initialized and is distinct from uninitialized.
  const empty = await temp(t, 'empty-');
  await mkdir(join(empty, '.polyforge/workflows/_installed'), { recursive: true });
  await writeFile(join(empty, '.polyforge/workflows/_installed/manifest.json'), JSON.stringify({ format: 1, builtins: {} }));
  assert.equal((await inspectLanes(factory, empty)).state, 'empty');
  assert.equal((await inspectLanes(factory, workspace)).state, 'uninitialized');
});

test('an interrupted initialization retries to completion and preserves the complete old set', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'retry-');
  const seed = laneFiles('alpha');
  const hash = contentHash(seed);
  // Simulate a crash after one content object landed but before the manifest was published.
  const partial = join(workspace, '.polyforge/workflows/_installed/content', hash.slice(7));
  await mkdir(partial, { recursive: true });
  await writeFile(join(partial, 'LANE.md'), seed['LANE.md']!);
  const manifest = await initializeWorkspace(factory, workspace);
  assert.equal(manifest.builtins.alpha?.state, 'installed');
  assert.equal(manifest.builtins.beta?.state, 'installed');
  const content = await readdir(join(workspace, '.polyforge/workflows/_installed/content'));
  assert.equal(content.filter(n => !n.startsWith('.')).length, 2);
  const { lanes } = workflow({ workspace, factory, version: 1 });
  assert.equal((await lanes.read('alpha')).files['steps/work.md'], 'do alpha\n');
  assert.equal((await lanes.read('beta')).files['LANE.md'], laneFiles('beta')['LANE.md']!);
  // Two concurrent initializations serialize to one valid manifest.
  const second = await temp(t, 'retry2-');
  const manifestPath = join(second, '.polyforge/workflows/_installed/manifest.json');
  const [a, b] = await Promise.all([initializeWorkspace(factory, second), initializeWorkspace(factory, join(second, '.'))]);
  assert.deepEqual(a, b);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).format, 1);
});

test('upgrade keeps old built-ins and custom copies; explicit update changes only the named lane; deletion never resurrects', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'upgrade-');
  await initializeWorkspace(factory, workspace);
  const { lanes } = workflow({ workspace, factory, version: 1 });
  const oldAlpha = await lanes.read('alpha');
  const oldBeta = await lanes.read('beta');
  await lanes.remove('beta', { ifHash: oldBeta.hash });
  await assert.rejects(lanes.read('beta'), (err: unknown) => err instanceof LaneError && err.code === 'lane-not-found');

  // A release changes both the header and the shared brief.
  await writeFactoryLane(factory, 'alpha', true, ' release-b');
  await writeFactoryLane(factory, 'beta', true, ' release-b');
  await initializeWorkspace(factory, workspace);
  assert.deepEqual((await lanes.read('alpha')).files, oldAlpha.files);
  assert.deepEqual((await lanes.seeds()).map(s => [s.name, s.status]), [['alpha', 'update'], ['beta', 'available']]);
  assert.equal((await lanes.read('alpha')).update?.hash, contentHash(laneFiles('alpha', true, ' release-b')));
  await assert.rejects(lanes.read('beta'), (err: unknown) => err instanceof LaneError && err.code === 'lane-not-found');

  const updated = await lanes.installBuiltin('alpha', await expectedInstall(lanes, 'alpha', 'installed', oldAlpha.hash));
  assert.equal(updated.hash, contentHash(laneFiles('alpha', true, ' release-b')));
  assert.match((await lanes.read('alpha')).files['_shared/steps/sync.md']!, /release-b/);
  await assert.rejects(lanes.read('beta'), (err: unknown) => err instanceof LaneError && err.code === 'lane-not-found');
  const restored = await lanes.snapshot('alpha', join(workspace, 'old-pin'), { ...oldAlpha.pin });
  assert.equal(restored.pin.hash, oldAlpha.hash);
  assert.equal(await readFile(join(workspace, 'old-pin/_shared/steps/sync.md'), 'utf8'), 'sync shared\n');
  const reinstalled = await lanes.installBuiltin('beta', await expectedInstall(lanes, 'beta', 'absent'));
  assert.equal(reinstalled.hash, contentHash(laneFiles('beta', true, ' release-b')));
  assert.equal((await lanes.seeds()).every(s => s.status === 'installed'), true);
});

test('same-name custom lanes are preserved as conflict, built-ins are read-only, and edits check ifHash', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'conflict-');
  const custom = join(workspace, '.polyforge/workflows/alpha');
  const files = laneFiles('alpha', true, ' my-custom');
  await mkdir(join(custom, 'steps'), { recursive: true });
  await mkdir(join(custom, '_shared/steps'), { recursive: true });
  for (const [path, body] of Object.entries(files)) await writeFile(join(custom, path), body);
  const manifest = await initializeWorkspace(factory, workspace);
  assert.equal(manifest.builtins.alpha?.state, 'conflict');
  assert.equal(manifest.builtins.beta?.state, 'installed');
  const { lanes } = workflow({ workspace, factory, version: 1 });
  const row = await lanes.read('alpha');
  assert.equal(row.builtin, false);
  assert.equal(row.pin.source, 'workspace');
  assert.match(row.files['LANE.md']!, /my-custom/);
  assert.equal((await lanes.read('beta')).builtin, true);
  const seeds = await lanes.seeds();
  assert.equal(seeds.find(s => s.name === 'alpha')?.status, 'conflict');
  await assert.rejects(lanes.installBuiltin('alpha', await expectedInstall(lanes, 'alpha', 'absent')), laneCode('lane-conflict'));
  await assert.rejects(lanes.write('beta', laneFiles('beta')), (err: unknown) => err instanceof LaneError && err.code === 'lane-readonly');
  const alphaHash = row.hash;
  const edited = { ...row.files, 'steps/work.md': 'edited\n' };
  await assert.rejects(lanes.write('alpha', edited), (err: unknown) => err instanceof LaneError && err.code === 'lane-conflict');
  await assert.rejects(lanes.write('alpha', edited, { ifHash: 'sha256:' + '0'.repeat(64) }), (err: unknown) => err instanceof LaneError && err.code === 'lane-conflict');
  await lanes.write('alpha', edited, { ifHash: alphaHash });
  assert.equal((await lanes.write('alpha', edited, { ifHash: alphaHash }).then(() => 'ok', (e: LaneError) => e.code)), 'lane-conflict');
  assert.equal((await lanes.read('alpha')).files['steps/work.md'], 'edited\n');
  // The custom stays editable even after removing the conflict marker.
  await assert.rejects(lanes.remove('beta', { ifHash: 'wrong' }), (err: unknown) => err instanceof LaneError && err.code === 'lane-conflict');
  await lanes.remove('alpha', { ifHash: contentHash(edited) });
  assert.equal((await lanes.seeds()).find(s => s.name === 'alpha')?.status, 'available');
});

test('registry installs are independent editable copies, recover old pins, distinguish local vs registration failure, and retry', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'registry-');
  await initializeWorkspace(factory, workspace);
  const tiny = laneFiles('tiny', false);
  const registry = memoryRegistry({ tiny: [tiny], alpha: [laneFiles('alpha')] });
  const { lanes } = workflow({ workspace, factory, version: 1, registry: registry.registry });
  await assert.rejects(lanes.install('alpha', 1), (err: unknown) => err instanceof LaneError && err.code === 'lane-conflict');
  registry.failInstall(true);
  await assert.rejects(lanes.install('tiny', 1), (err: unknown) => err instanceof LaneError && err.code === 'lane-unavailable' && /project registration failed/.test(err.message));
  assert.ok(existsSync(join(workspace, '.polyforge/workflows/tiny/LANE.md')));
  const installed = await lanes.install('tiny', 1);
  assert.deepEqual(installed, { name: 'tiny', version: 1, registered: true });
  assert.deepEqual(registry.calls.install, ['tiny@1', 'tiny@1']);
  const row = await lanes.read('tiny');
  assert.equal(row.pin.source, 'workspace');
  assert.equal(row.pin.version, 0);
  assert.equal(row.builtin, false);
  assert.equal(row.versionLabel, '1');
  const originalPin = { ...row.pin };
  const edited = { ...row.files, 'steps/work.md': 'edit\n' };
  await lanes.write('tiny', edited, { ifHash: row.hash });
  assert.equal((await lanes.publish('tiny')).version, 2);
  assert.equal(registry.calls.publish.at(-1), 'tiny');
  const old = await lanes.snapshot('tiny', join(workspace, 'old-tiny'), originalPin);
  assert.equal(old.pin.hash, originalPin.hash);
  assert.equal(await readFile(join(workspace, 'old-tiny/steps/work.md'), 'utf8'), 'do tiny\n');
  const registryPin = { source: 'registry' as const, name: 'tiny', version: 1, hash: contentHash(tiny) };
  const pinnedArchive = await lanes.snapshot('tiny', join(workspace, 'registry-pin'), registryPin);
  assert.deepEqual(pinnedArchive.pin, registryPin);
  assert.equal(await readFile(join(workspace, 'registry-pin/steps/work.md'), 'utf8'), 'do tiny\n');
  await assert.rejects(lanes.snapshot('tiny', join(workspace, 'bad-reg'), { ...registryPin, hash: 'sha256:' + '2'.repeat(64) }), /hash/);
  await assert.rejects(lanes.snapshot('tiny', join(workspace, 'bad-reg-v'), { ...registryPin, version: 9 }), (err: unknown) => err instanceof LaneError && err.code === 'lane-unavailable');
  await assert.rejects(lanes.snapshot('tiny', join(workspace, 'bad'), { ...originalPin, hash: 'sha256:' + '1'.repeat(64) }), /hash/);
  await lanes.remove('tiny', { ifHash: contentHash(edited) });
  assert.equal((await lanes.snapshot('tiny', join(workspace, 'after-delete'), originalPin)).pin.hash, originalPin.hash);
  await assert.rejects(lanes.read('tiny'), (err: unknown) => err instanceof LaneError && err.code === 'lane-not-found');
});

test('list never calls the registry; catalog is the only registry listing; broken entries carry errors', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'offline-');
  await initializeWorkspace(factory, workspace);
  const broken = join(workspace, '.polyforge/workflows/broken');
  await mkdir(broken, { recursive: true });
  await writeFile(join(broken, 'LANE.md'), 'not yaml');
  for (const mode of ['throw', 'never'] as const) {
    let listed = 0;
    const registry: LaneRegistry = {
      list: () => {
        listed++;
        if (mode === 'throw') return Promise.reject(new Error('offline'));
        return new Promise(() => {});
      },
      async archive() { throw new Error('offline'); },
      async publish() { throw new Error('offline'); },
      async install() { throw new Error('offline'); },
    };
    const { lanes } = workflow({ workspace, factory, version: 1, registry });
    const rows = await lanes.list();
    assert.equal(listed, 0);
    assert.ok(rows.some(r => r.name === 'alpha' && r.builtin === true));
    const bad = rows.find(r => r.name === 'broken');
    assert.ok(bad?.error);
    const row = await lanes.read('alpha');
    assert.equal(row.header.lane, 'alpha');
    if (mode === 'throw') {
      await assert.rejects(lanes.catalog(), (err: unknown) => err instanceof LaneError && err.code === 'lane-unavailable');
    } else {
      const race = await Promise.race([lanes.catalog().then(() => 'listed'), new Promise(r => setTimeout(() => r('pending'), 20))]);
      assert.equal(race, 'pending');
    }
  }
});

test('two workspaces are independent; two projects in one workspace share the set and the write queue', async t => {
  const factory = await makeFactory(t);
  const wsA = await temp(t, 'space-a-');
  const wsB = await temp(t, 'space-b-');
  await initializeWorkspace(factory, wsA);
  await initializeWorkspace(factory, wsB);
  const a = workflow({ workspace: wsA, factory, version: 1 }).lanes;
  const b = workflow({ workspace: wsB, factory, version: 1 }).lanes;
  const rowA = await a.read('alpha');
  await a.remove('alpha', { ifHash: rowA.hash });
  assert.equal((await b.read('alpha')).builtin, true);
  await assert.rejects(a.read('alpha'), (err: unknown) => err instanceof LaneError && err.code === 'lane-not-found');
  // Two project-facing service instances resolve the same workspace path; one concurrent write wins its CAS.
  const projectA = workflow({ workspace: wsA, factory, version: 1 }).lanes;
  const projectB = workflow({ workspace: join(wsA, '.'), factory, version: 1 }).lanes;
  const noteFiles = laneFiles('note', false);
  await projectA.write('note', noteFiles);
  const note = await projectA.read('note');
  const edit = (text: string): LaneFiles => ({ ...note.files, 'steps/work.md': text });
  const outcomes = await Promise.all([
    projectA.write('note', edit('one\n'), { ifHash: note.hash }).then(() => 'ok', (e: LaneError) => e.code),
    projectB.write('note', edit('two\n'), { ifHash: note.hash }).then(() => 'ok', (e: LaneError) => e.code),
  ]);
  // One CAS wins and one conflicts on the shared normalized-path queue; no partial directory is visible.
  assert.deepEqual(outcomes.sort(), ['lane-conflict', 'ok']);
  const after = await projectB.read('note');
  assert.ok(after.files['steps/work.md'] === 'one\n' || after.files['steps/work.md'] === 'two\n');
  assert.equal((await readdir(join(wsA, '.polyforge/workflows'))).some(n => n.endsWith('.tmp')), false);
});

test('factory pins are exact-content and missing content fails explicitly instead of using the latest lane', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'pins-');
  await initializeWorkspace(factory, workspace);
  const { lanes } = workflow({ workspace, factory, version: 1 });
  const alpha = await lanes.read('alpha');
  await writeFactoryLane(factory, 'alpha', true, ' newer');
  const newer = (await lanes.seeds()).find(s => s.name === 'alpha')!;
  await lanes.installBuiltin('alpha', { seedHash: newer.hash, expect: 'installed', ifHash: alpha.hash });
  const missing = 'sha256:' + 'a'.repeat(64);
  await assert.rejects(lanes.read('alpha', { source: 'factory', name: 'alpha', version: 1, hash: missing }),
    (err: unknown) => err instanceof LaneError && err.code === 'lane-not-found');
  await assert.rejects(lanes.read('alpha', { source: 'workspace', name: 'alpha', version: 0, hash: missing }),
    (err: unknown) => err instanceof LaneError && err.code === 'lane-not-found');
  assert.equal((await lanes.read('alpha', alpha.pin)).header.lane, 'alpha');
  // Delete removes the local custom but the archived old content still serves the old workspace pin.
  const customFiles = laneFiles('alpha', true, ' custom');
  await lanes.write('custom', { ...customFiles, 'LANE.md': customFiles['LANE.md']!.replace('alpha', 'custom') }, {});
  const customRow = await lanes.read('custom');
  await lanes.remove('custom', { ifHash: customRow.hash });
  const restored = await lanes.snapshot('custom', join(workspace, 'custom-restore'), customRow.pin);
  assert.equal(restored.pin.hash, customRow.hash);
  assert.equal(restored.header.lane, 'custom');
  const beta = await lanes.read('beta');
  await lanes.write('beta2', { ...laneFiles('beta', true), 'LANE.md': laneFiles('beta', true)['LANE.md']!.replace('lane: beta', 'lane: beta2') }, {});
  const beta2 = await lanes.read('beta2');
  const body = beta2.files['LANE.md']!.replace('lane: beta2', 'lane: beta');
  await assert.rejects(lanes.write('beta', { ...beta.files, 'LANE.md': body }, { ifHash: beta.hash }),
    (err: unknown) => err instanceof LaneError && err.code === 'lane-readonly');
  assert.equal(shortHash(beta.hash), beta.versionLabel);
});

test('initialization recovers only recognized interrupted custom replacements', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'recover-');
  await initializeWorkspace(factory, workspace);
  const local = join(workspace, '.polyforge/workflows');
  await mkdir(join(local, 'note/steps'), { recursive: true });
  const oldFiles = laneFiles('note', false);
  await writeFile(join(local, 'note/LANE.md'), oldFiles['LANE.md']!);
  await writeFile(join(local, 'note/steps/work.md'), oldFiles['steps/work.md']!);
  const suffix = '1234.abcdef12';
  await rename(join(local, 'note'), join(local, `.note.${suffix}.old`));
  const tmp = join(local, `.note.${suffix}.tmp`);
  await mkdir(join(tmp, 'steps'), { recursive: true });
  const newFiles = laneFiles('note', false, ' new');
  await writeFile(join(tmp, 'LANE.md'), newFiles['LANE.md']!);
  await writeFile(join(tmp, 'steps/work.md'), newFiles['steps/work.md']!);
  await mkdir(join(local, '.keep-user-dir'), { recursive: true });
  const { lanes: probe } = workflow({ workspace, factory, version: 1 });
  await assert.rejects(probe.read('note'), laneCode('lane-not-found'));
  assert.ok(!(await probe.list()).some(r => r.name === 'note'));
  await probe.seeds();
  await inspectLanes(factory, workspace);
  await assert.rejects(readLaneDirectory(join(local, 'note')));
  assert.equal(existsSync(join(local, `.note.${suffix}.old`)), true);
  assert.equal(existsSync(join(local, `.note.${suffix}.tmp`)), true);
  await initializeWorkspace(factory, workspace);
  const { lanes } = workflow({ workspace, factory, version: 1 });
  assert.equal((await lanes.read('note')).files['steps/work.md'], oldFiles['steps/work.md']);
  assert.equal(existsSync(join(local, `.note.${suffix}.old`)), false);
  assert.equal(existsSync(join(local, `.note.${suffix}.tmp`)), false);
  assert.equal(existsSync(join(local, '.keep-user-dir')), true);
  await initializeWorkspace(factory, workspace);
  assert.equal((await lanes.read('note')).files['steps/work.md'], oldFiles['steps/work.md']);
  // A complete target wins and stale recognized leftovers are cleaned.
  await lanes.write('note', newFiles, { ifHash: contentHash(oldFiles) });
  await mkdir(join(local, `.note.${suffix}.old`), { recursive: true });
  await mkdir(join(local, `.note.${suffix}.tmp`), { recursive: true });
  await initializeWorkspace(factory, workspace);
  assert.equal((await lanes.read('note')).files['steps/work.md'], newFiles['steps/work.md']);
  assert.equal(existsSync(join(local, `.note.${suffix}.old`)), false);
  assert.equal(existsSync(join(local, `.note.${suffix}.tmp`)), false);
  // Removing after an interrupted replacement does not resurrect the lane.
  await lanes.remove('note', { ifHash: contentHash(newFiles) });
  await initializeWorkspace(factory, workspace);
  await assert.rejects(lanes.read('note'), laneCode('lane-not-found'));
  // A failed recovery keeps the only old copy; fixing it lets a retry restore it.
  const bad = laneFiles('bad', false);
  await lanes.write('bad', bad);
  const badOld = join(local, `.bad.${suffix}.old`);
  await rename(join(local, 'bad'), badOld);
  await writeFile(join(badOld, 'LANE.md'), 'broken');
  await assert.rejects(initializeWorkspace(factory, workspace), laneCode('lane-invalid'));
  assert.equal(existsSync(join(badOld, 'LANE.md')), true);
  await writeFile(join(badOld, 'LANE.md'), bad['LANE.md']!);
  await initializeWorkspace(factory, workspace);
  assert.equal((await lanes.read('bad')).hash, contentHash(bad));
  assert.equal(existsSync(badOld), false);
  // A pure new custom write interrupted before LANE.md does not block initialization.
  const orphan = join(local, '.note.123.abcdef00.tmp');
  await mkdir(join(orphan, 'steps'), { recursive: true });
  await writeFile(join(orphan, 'steps/work.md'), 'partial');
  await initializeWorkspace(factory, workspace);
  await initializeWorkspace(factory, workspace);
  assert.ok((await lanes.list()).some(r => r.name === 'alpha'));
  assert.equal(existsSync(orphan), false);
  await lanes.write('note', laneFiles('note', false));
  assert.equal((await lanes.read('note')).header.lane, 'note');
});
test('initialization and custom writes do not trigger the claim crash point', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'init-crash-');
  const code = "import { initializeWorkspace, workflow } from '@polyforge/workflow'; const [f, w] = process.argv.slice(1); await initializeWorkspace(f, w); await workflow({ factory: f, workspace: w, version: 1 }).lanes.write('note', { 'LANE.md': '---\\nformat: 1\\nlane: note\\nsummary: n\\nsteps: [{id: s, run: tool:sync}]\\n---\\n' });";
  const run = spawnSync(process.execPath, ['--conditions=source', '--input-type=module', '-e', code, factory, workspace], {
    cwd: join(import.meta.dirname, '../../..'), encoding: 'utf8',
    env: { ...process.env, PF_CRASH_AT: 'lane.briefs-published' },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(await readFile(join(workspace, '.polyforge/workflows/_installed/manifest.json'), 'utf8')).format, 1);
});
test('an installed built-in with a manually created same-name custom directory conflicts consistently', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'same-name-');
  await initializeWorkspace(factory, workspace);
  const { lanes } = workflow({ workspace, factory, version: 1 });
  const alpha = await lanes.read('alpha');
  const custom = join(workspace, '.polyforge/workflows/alpha');
  const files = laneFiles('alpha', true, ' user');
  await mkdir(join(custom, 'steps'), { recursive: true });
  await mkdir(join(custom, '_shared/steps'), { recursive: true });
  for (const [path, body] of Object.entries(files)) await writeFile(join(custom, path), body);
  const list = await lanes.list();
  assert.match(list.find(r => r.name === 'alpha')?.error ?? '', /both an installed built-in and a custom directory/);
  for (const run of [
    () => lanes.read('alpha'),
    () => lanes.snapshot('alpha', join(workspace, 'snap')),
    () => lanes.write('alpha', files, { ifHash: contentHash(files) }),
    () => lanes.remove('alpha', { ifHash: contentHash(files) }),
    () => lanes.installBuiltin('alpha', { seedHash: alpha.update?.hash ?? alpha.hash, expect: 'installed', ifHash: alpha.hash }),
  ]) await assert.rejects(run(), laneCode('lane-conflict'));
  assert.equal(await readFile(join(custom, 'LANE.md'), 'utf8'), files['LANE.md']);
  assert.ok((await inspectLanes(factory, workspace)).find(r => r.name === 'alpha')?.errors.some(e => /both an installed built-in/.test(e)));
  assert.equal((await lanes.seeds()).find(s => s.name === 'alpha')?.status, 'conflict');
});
test('update, delete and write check the opened content and reject stale or missing identities', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'identity-');
  await initializeWorkspace(factory, workspace);
  const { lanes } = workflow({ workspace, factory, version: 1 });
  const alpha = await lanes.read('alpha');
  const beta = await lanes.read('beta');
  await assert.rejects((lanes.remove as unknown as (name: string) => Promise<void>)('beta'), laneCode('lane-conflict'));
  await lanes.remove('beta', { ifHash: beta.hash });
  await assert.rejects(lanes.remove('beta', { ifHash: beta.hash }), laneCode('lane-conflict'));
  await assert.rejects(lanes.write('beta', laneFiles('beta'), { ifHash: beta.hash }), laneCode('lane-conflict'));
  await assert.rejects(lanes.read('beta'), laneCode('lane-not-found'));
  // After a package swap or original change, an old page's seed hash conflicts.
  await writeFactoryLane(factory, 'alpha', true, ' swap');
  const seed = (await lanes.seeds()).find(s => s.name === 'alpha')!;
  await assert.rejects(lanes.installBuiltin('alpha', { seedHash: alpha.update?.hash ?? alpha.hash, expect: 'installed', ifHash: alpha.hash }), laneCode('lane-conflict'));
  await assert.rejects(lanes.installBuiltin('alpha', { seedHash: seed.hash, expect: 'installed', ifHash: 'sha256:' + '0'.repeat(64) }), laneCode('lane-conflict'));
  await assert.rejects(lanes.installBuiltin('alpha', { seedHash: seed.hash, expect: 'installed' }), laneCode('lane-conflict'));
  await assert.rejects(lanes.installBuiltin('alpha', { seedHash: seed.hash, expect: 'absent' }), laneCode('lane-conflict'));
  const updated = await lanes.installBuiltin('alpha', { seedHash: seed.hash, expect: 'installed', ifHash: alpha.hash });
  assert.equal(updated.hash, seed.hash);
  await rm(join(factory, 'alpha'), { recursive: true, force: true });
  await assert.rejects(lanes.installBuiltin('alpha', { seedHash: seed.hash, expect: 'installed', ifHash: updated.hash }), laneCode('lane-conflict'));
  await lanes.write('gamma', laneFiles('gamma', false));
  await assert.rejects(lanes.write('gamma', laneFiles('gamma', false), { ifHash: 'sha256:' + '0'.repeat(64) }), laneCode('lane-conflict'));
  await lanes.remove('gamma', { ifHash: contentHash(laneFiles('gamma', false)) });
  await assert.rejects(lanes.write('gamma', laneFiles('gamma', false), { ifHash: contentHash(laneFiles('gamma', false)) }), laneCode('lane-conflict'));
});

test('rename publishes target and removes source inside one workspace write', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'rename-');
  await initializeWorkspace(factory, workspace);
  const { lanes } = workflow({ workspace, factory, version: 1 });
  const srcFiles = laneFiles('source', false);
  await lanes.write('source', srcFiles);
  const src = await lanes.read('source');
  const targetFiles = laneFiles('target', false, ' renamed');
  const moved = await lanes.rename('source', 'target', targetFiles, { ifHash: src.hash });
  assert.equal(moved.header.lane, 'target');
  assert.equal(moved.hash, contentHash(targetFiles));
  await assert.rejects(lanes.read('source'), laneCode('lane-not-found'));
  assert.equal((await lanes.snapshot('source', join(workspace, 'old-source'), src.pin)).pin.hash, src.hash);
  await lanes.write('other', laneFiles('other', false));
  const other = await lanes.read('other');
  await assert.rejects(lanes.rename('other', 'target', targetFiles, { ifHash: other.hash }), laneCode('lane-conflict'));
  await assert.rejects(lanes.rename('other', 'other2', laneFiles('other2', false), { ifHash: 'sha256:' + '0'.repeat(64) }), laneCode('lane-conflict'));
  await assert.rejects(lanes.rename('other', 'alpha', laneFiles('alpha', false), { ifHash: other.hash }), laneCode('lane-conflict'));
  await lanes.remove('other', { ifHash: other.hash });
  await lanes.write('left', laneFiles('left', false));
  const left = await lanes.read('left');
  const [r1, r2] = await Promise.allSettled([
    lanes.rename('left', 'right', laneFiles('right', false, ' right'), { ifHash: left.hash }),
    lanes.write('right', laneFiles('right', false, ' other')),
  ]);
  assert.equal(r1.status, 'fulfilled');
  assert.equal((r2 as PromiseRejectedResult).status, 'rejected');
  assert.equal(((r2 as PromiseRejectedResult).reason as LaneError).code, 'lane-conflict');
  assert.equal((await lanes.read('right')).files['steps/work.md'], 'do right right\n');
  await lanes.write('old2', laneFiles('old2', false));
  await lanes.write('new2', laneFiles('new2', false));
  const o2 = await lanes.read('old2'), n2 = await lanes.read('new2');
  await Promise.allSettled([
    lanes.rename('old2', 'new2', laneFiles('new2', false), { ifHash: o2.hash }),
    lanes.remove('new2', { ifHash: n2.hash }),
  ]);
  const names = (await lanes.list()).map(r => r.name);
  assert.equal(names.includes('old2') || names.includes('new2'), true);
});
test('registry retry keeps identical content and rejects changed content or version', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'retry-identity-');
  await initializeWorkspace(factory, workspace);
  const tiny = laneFiles('tiny', false);
  const registry = memoryRegistry({ tiny: [tiny, { ...tiny, 'steps/work.md': 'v2\n' }] });
  const { lanes } = workflow({ workspace, factory, version: 1, registry: registry.registry });
  registry.failInstall(true);
  await assert.rejects(lanes.install('tiny', 1), laneCode('lane-unavailable'));
  await lanes.install('tiny', 1);
  await assert.rejects(lanes.install('tiny', 2), laneCode('lane-conflict'));
  await lanes.write('tiny', { ...tiny, 'steps/work.md': 'local\n' }, { ifHash: contentHash(tiny) });
  await assert.rejects(lanes.install('tiny', 1), laneCode('lane-conflict'));
});

test('catalogRead fetches one archive summary and steps on demand', async t => {
  const factory = await makeFactory(t);
  const workspace = await temp(t, 'catalog-read-');
  await initializeWorkspace(factory, workspace);
  const tiny = laneFiles('tiny', false);
  const registry = memoryRegistry({ tiny: [tiny] });
  const { lanes } = workflow({ workspace, factory, version: 1, registry: registry.registry });
  const meta = await lanes.catalogRead('tiny', 1);
  assert.equal(meta.name, 'tiny');
  assert.equal(meta.version, 1);
  assert.equal(meta.summary, 'lane tiny');
  assert.equal(meta.steps[0]?.id, 'work');
  assert.deepEqual(registry.calls.archive, ['tiny@1']);
  await lanes.list();
  assert.equal(registry.calls.archive.length, 1);
  assert.equal(registry.calls.list, 0);
  await assert.rejects(lanes.catalogRead('tiny', 0), laneCode('lane-invalid'));
  await assert.rejects(lanes.catalogRead('missing', 1), laneCode('lane-unavailable'));
  await assert.rejects(workflow({ workspace, factory, version: 1 }).lanes.catalogRead('tiny', 1), laneCode('lane-unavailable'));
});
