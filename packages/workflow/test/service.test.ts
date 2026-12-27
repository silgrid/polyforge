import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rename, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  contentHash, customWorkflowsDir, inspectLanes, LaneError, laneFor, laneOf, laneRegistry, missingLanes, readLaneDirectory, shortHash, workflow,
  type LaneFiles, type LaneRegistry,
} from '../index.ts';
import { writeLane } from './write-lane.ts';

const realFactory = join(import.meta.dirname, '../../../workflows');

const laneCode = (code: string) => (err: unknown) => err instanceof LaneError && err.code === code;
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

async function writeCustom(custom: string, name: string, files: LaneFiles) {
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(custom, name, path, '..'), { recursive: true });
    await writeFile(join(custom, name, path), body);
  }
}

async function setup(t: { after(fn: () => unknown): void }, names?: string[]) {
  const factory = await makeFactory(t, names);
  const root = await temp(t, 'host-');
  const custom = customWorkflowsDir(root);
  return { factory, root, custom, roots: { factory, custom }, ...workflow({ factory, custom }) };
}

test('every shipped lane is read from the host package, with its shared briefs, and nothing is written', async t => {
  const custom = customWorkflowsDir(await temp(t, 'shipped-'));
  const { lanes } = workflow({ factory: realFactory, custom });
  const names = (await readdir(realFactory, { withFileTypes: true })).filter(d => d.isDirectory() && !d.name.startsWith('_')).map(d => d.name).sort();
  assert.equal(names.length, 4);
  const list = await lanes.list();
  assert.deepEqual(list.map(l => l.name), names);
  for (const row of list) {
    assert.deepEqual([row.builtin, row.readonly, row.source, row.version], [true, true, 'factory', 1]);
    assert.ok(row.header);
    assert.equal(row.versionLabel, shortHash(row.hash!));
  }
  assert.ok((await lanes.read('develop')).files['_shared/steps/review.md']);
  assert.equal((await readLaneDirectory(join(realFactory, 'develop'))).pin.source, 'factory');
  assert.equal((await inspectLanes({ factory: realFactory, custom })).every(row => row.dir === join(realFactory, row.name) && !row.errors.length), true);
  assert.equal(existsSync(custom), false);
  for (const name of names) {
    const dest = join(await temp(t, 'snap-'), name);
    const { header } = await lanes.snapshot(name, dest);
    assert.equal(header.lane, name);
    for (const { brief } of header.steps) if (brief) assert.ok((await readFile(join(dest, brief), 'utf8')).trim());
  }
});

test('a new host package changes the built-ins at once; a lane frozen before it is still read by its pin', async t => {
  const { factory, root, custom, lanes } = await setup(t, ['alpha', 'beta', 'gamma']);
  const old = await lanes.snapshot('alpha', join(root, 'first'));
  const gamma = await lanes.snapshot('gamma', join(root, 'gamma'));
  // A claim reads the lane first and freezes it by that pin, before anything stored its content.
  const { pin } = await lanes.read('alpha');
  assert.deepEqual((await workflow({ factory, custom: join(root, 'fresh') }).lanes.snapshot('alpha', join(root, 'by-pin'), pin)).pin, pin);
  const beta = await lanes.read('beta');
  await writeFactoryLane(factory, 'alpha', true, ' release-b');
  await rm(join(factory, 'gamma'), { recursive: true });

  const next = workflow({ factory, custom }).lanes;
  const hash = contentHash(laneFiles('alpha', true, ' release-b'));
  assert.equal((await next.read('alpha')).hash, hash);
  assert.deepEqual((await next.list()).map(row => [row.name, row.name === 'alpha' ? row.hash === hash : undefined]), [['alpha', true], ['beta', undefined]]);
  assert.equal((await next.snapshot('alpha', join(root, 'second'))).pin.hash, hash);

  assert.deepEqual((await next.snapshot('alpha', join(root, 'again'), old.pin)).pin, old.pin);
  assert.equal(await readFile(join(root, 'again/_shared/steps/sync.md'), 'utf8'), 'sync shared\n');
  assert.equal((await next.read('gamma', gamma.pin)).header.lane, 'gamma');
  await assert.rejects(next.read('gamma'), laneCode('lane-not-found'));
  // Without the pinned content a claim is refused, never given the current lane.
  await assert.rejects(next.read('beta', beta.pin), laneCode('lane-not-found'));
});

test('built-ins are read-only: no edit, save under their name, or removal', async t => {
  const { lanes } = await setup(t);
  const { hash } = await lanes.read('alpha');
  await assert.rejects(lanes.openCopy({ kind: 'edit', name: 'alpha' }), laneCode('lane-readonly'));
  await assert.rejects(lanes.remove('alpha', { ifHash: hash }), laneCode('lane-readonly'));
  await assert.rejects(lanes.openCopy({ kind: 'new', name: 'alpha' }), laneCode('lane-name-conflict'));
  await assert.rejects(lanes.openCopy({ kind: 'clone', name: 'beta', source: 'alpha' }), laneCode('lane-name-conflict'));
  const copy = await lanes.openCopy({ kind: 'clone', name: 'mine', source: 'alpha' });
  await lanes.writeCopy(copy.id, { path: 'LANE.md', content: laneFiles('alpha')['LANE.md']! });
  await assert.rejects(lanes.saveCopy(copy.id), laneCode('lane-name-conflict'));
  assert.equal((await lanes.read('alpha')).builtin, true);
});

test('a custom lane cannot be named session', async t => {
  const { lanes } = await setup(t);
  const refused = (err: unknown) => laneCode('lane-name-conflict')(err) && /工作流名称 session /.test(String(err));
  await assert.rejects(lanes.openCopy({ kind: 'new', name: 'session' }), refused);
  await assert.rejects(lanes.openCopy({ kind: 'clone', name: 'session', source: 'alpha' }), refused);
  const copy = await lanes.openCopy({ kind: 'clone', name: 'mine', source: 'alpha' });
  await lanes.writeCopy(copy.id, { path: 'LANE.md', content: copy.files['LANE.md']!.replace('lane: mine', 'lane: session') });
  await assert.rejects(lanes.saveCopy(copy.id), refused);
});

test('a custom lane keeps running when a later package ships its name; saving asks for another name and then both are there', async t => {
  const { factory, custom, roots, lanes } = await setup(t);
  const saved = await writeLane(lanes, 'gamma', laneFiles('gamma', true, ' mine'));
  await writeFactoryLane(factory, 'gamma', true, ' shipped');

  const read = await lanes.read('gamma');
  assert.deepEqual([read.hash, read.pin.source, read.builtin], [saved.hash, 'workspace', false]);
  const rows = (await inspectLanes(roots)).filter(row => row.name === 'gamma');
  assert.deepEqual(rows.map(row => [row.dir, row.sameNameAsBuiltin, row.errors.length]), [[join(custom, 'gamma'), true, 0]]);
  assert.equal((await inspectLanes(roots)).find(row => row.name === 'alpha')?.sameNameAsBuiltin, undefined);

  const edit = await lanes.openCopy({ kind: 'edit', name: 'gamma' });
  await assert.rejects(lanes.saveCopy(edit.id), (err: unknown) => laneCode('lane-name-conflict')(err) && /同名，请改名/.test(String(err)));
  await lanes.writeCopy(edit.id, { path: 'LANE.md', content: edit.files['LANE.md']!.replace('lane: gamma', 'lane: gamma-mine') });
  assert.equal((await lanes.saveCopy(edit.id)).header.lane, 'gamma-mine');
  assert.deepEqual((await lanes.list()).filter(row => row.name.startsWith('gamma')).map(row => [row.name, row.builtin]), [['gamma', true], ['gamma-mine', false]]);
});

test('each handbook part has one edited copy for the host and falls back to the shipped one', async t => {
  const { factory, custom, handbook } = await setup(t);
  await mkdir(join(factory, '_butler'));
  const parts = ['common', 'ticket'] as const;
  for (const part of parts) await writeFile(join(factory, `_butler/${part}.md`), `factory ${part}`);
  for (const part of parts) {
    assert.equal(await handbook.read(part), `factory ${part}`);
    await handbook.write(part, `custom ${part}`);
    assert.equal(await workflow({ factory, custom }).handbook.read(part), `custom ${part}`);
  }
  await handbook.reset('common');
  assert.equal(await handbook.read('common'), 'factory common');
  assert.deepEqual([handbook.edited('common'), handbook.edited('ticket')], [false, true]);
  assert.equal(await handbook.read('ticket'), 'custom ticket');
  await handbook.reset('ticket');
  await handbook.reset('ticket');
  for (const part of parts) assert.equal(await handbook.read(part), `factory ${part}`);
  await assert.rejects(handbook.read('other' as never), /未知的管家手册部分/);
});

test('registry pins read the archive by version; workspace pins survive edits and removal', async t => {
  const { factory, root, custom } = await setup(t);
  const tiny = laneFiles('tiny', false);
  const registry: LaneRegistry = { async archive(name, version) {
    if (version !== 1) throw new Error(`missing archive ${name}@${version}`);
    return { ...tiny };
  } };
  const { lanes } = workflow({ factory, custom, registry });
  const saved = await writeLane(lanes, 'tiny', tiny);
  assert.deepEqual([saved.pin.source, saved.pin.version, saved.builtin], ['workspace', 0, false]);
  const updated = await writeLane(lanes, 'tiny', { ...saved.files, 'steps/work.md': 'edit\n' }, { ifHash: saved.hash });
  await lanes.snapshot('tiny', join(root, 'old-tiny'), saved.pin);
  assert.equal(await readFile(join(root, 'old-tiny/steps/work.md'), 'utf8'), 'do tiny\n');
  const pin = { source: 'registry' as const, name: 'tiny', version: 1, hash: contentHash(tiny) };
  assert.deepEqual((await lanes.snapshot('tiny', join(root, 'registry-pin'), pin)).pin, pin);
  await assert.rejects(lanes.read('tiny', { ...pin, hash: 'sha256:' + '2'.repeat(64) }), /hash/);
  await assert.rejects(lanes.read('tiny', { ...pin, version: 9 }), laneCode('lane-unavailable'));
  await assert.rejects(workflow({ factory, custom }).lanes.read('tiny', pin), laneCode('lane-unavailable'));
  await lanes.remove('tiny', { ifHash: updated.hash });
  assert.equal((await lanes.snapshot('tiny', join(root, 'after-delete'), saved.pin)).pin.hash, saved.hash);
  await assert.rejects(lanes.read('tiny'), laneCode('lane-not-found'));

  const paths: string[] = [];
  const hub = { async doRaw(method: string, path: string) { paths.push(`${method} ${path}`); return Buffer.from(JSON.stringify(tiny)); } };
  assert.deepEqual(await laneRegistry(hub).archive('tiny', 3), tiny);
  assert.deepEqual(paths, ['GET /api/v1/workflows/tiny/versions/3']);
});

test('a broken lane is listed with its error and does not hide the others', async t => {
  const { factory, custom, roots, lanes } = await setup(t);
  await mkdir(join(custom, 'broken'), { recursive: true });
  await writeFile(join(custom, 'broken/LANE.md'), 'not yaml');
  await writeFile(join(factory, 'beta/LANE.md'), 'not yaml');
  assert.deepEqual((await lanes.list()).map(row => [row.name, row.builtin, !!row.error]), [['alpha', true, false], ['beta', true, true], ['broken', false, true]]);
  assert.deepEqual((await inspectLanes(roots)).flatMap(row => row.errors.map(error => error.split(': ')[0])), [join(factory, 'beta/LANE.md'), join(custom, 'broken/LANE.md')]);
  await assert.rejects(lanes.read('beta'), laneCode('lane-invalid'));
  await assert.rejects(inspectLanes({ factory: join(factory, 'gone'), custom }), { code: 'ENOENT' });
});

test('every reader of a host shares one set and one write queue', async t => {
  const { factory, custom, lanes } = await setup(t);
  const other = workflow({ factory, custom: join(custom, '.') }).lanes;
  await writeLane(lanes, 'note', laneFiles('note', false));
  assert.equal((await other.read('note')).header.lane, 'note');
  const edit = await lanes.openCopy({ kind: 'edit', name: 'note' });
  const outcomes = await Promise.all([lanes, other].map((one, i) =>
    one.writeCopy(edit.id, { ifHash: edit.hash, path: 'steps/work.md', content: `${i}\n` }).then(() => 'ok', (e: LaneError) => e.code)));
  assert.deepEqual(outcomes.sort(), ['lane-conflict', 'ok']);
});

test('the lane reads of tickets: header by name or pin, none when unknown, and the queued tickets no lane fits', async t => {
  const { factory, root, roots, lanes } = await setup(t);
  await writeLane(lanes, 'note', laneFiles('note', false));
  assert.equal((await laneFor(roots, 'note'))?.lane, 'note');
  assert.equal(await laneFor(roots, 'gone'), null);
  assert.equal(await laneFor(null, 'note'), null);
  const { pin } = await lanes.snapshot('alpha', join(root, 'claimed'));
  await rm(join(factory, 'alpha'), { recursive: true });
  const source = { laneRoots: async () => roots, aihub: async () => ({ doRaw: async () => null }) };
  assert.equal((await laneOf(source, 'alpha', pin))?.lane, 'alpha');
  assert.equal(await laneOf(source, 'alpha'), null);
  assert.equal(await laneOf({ ...source, laneRoots: async () => null }, 'beta'), null);
  const items = [{ id: 'wi_2', bundle_name: 'gone', status: 'ready' }, { id: 'wi_1', slug: 'one', bundle_name: 'gone', status: 'draft' },
    { id: 'wi_3', bundle_name: 'note', status: 'ready' }, { id: 'wi_4', bundle_name: 'gone', status: 'done' }];
  assert.deepEqual((await missingLanes(roots, items))?.map(row => [row.id, row.slug, row.bundle]), [['wi_1', 'one', 'gone'], ['wi_2', '', 'gone']]);
  assert.equal(await missingLanes(roots, items.slice(2)), null);
});

test("a main session's ticket is not missing its lane", async t => {
  const { roots } = await setup(t);
  const items = [{ id: 'wi_1', bundle_name: 'session', status: 'draft' }, { id: 'wi_2', bundle_name: 'gone', status: 'draft' }];
  assert.deepEqual((await missingLanes(roots, items))?.map(row => row.id), ['wi_2']);
});

test('reconciling recovers only recognized interrupted custom replacements', async t => {
  const { roots, custom: local, lanes } = await setup(t);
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
  await assert.rejects(lanes.read('note'), laneCode('lane-not-found'));
  assert.ok(!(await lanes.list()).some(r => r.name === 'note'));
  await inspectLanes(roots);
  await assert.rejects(readLaneDirectory(join(local, 'note')));
  assert.equal(existsSync(join(local, `.note.${suffix}.old`)), true);
  assert.equal(existsSync(join(local, `.note.${suffix}.tmp`)), true);
  await lanes.reconcile();
  assert.equal((await lanes.read('note')).files['steps/work.md'], oldFiles['steps/work.md']);
  assert.equal(existsSync(join(local, `.note.${suffix}.old`)), false);
  assert.equal(existsSync(join(local, `.note.${suffix}.tmp`)), false);
  assert.equal(existsSync(join(local, '.keep-user-dir')), true);
  await lanes.reconcile();
  assert.equal((await lanes.read('note')).files['steps/work.md'], oldFiles['steps/work.md']);
  // A complete target wins and stale recognized leftovers are cleaned.
  await writeLane(lanes, 'note', newFiles, { ifHash: contentHash(oldFiles) });
  await mkdir(join(local, `.note.${suffix}.old`), { recursive: true });
  await mkdir(join(local, `.note.${suffix}.tmp`), { recursive: true });
  await lanes.reconcile();
  assert.equal((await lanes.read('note')).files['steps/work.md'], newFiles['steps/work.md']);
  assert.equal(existsSync(join(local, `.note.${suffix}.old`)), false);
  assert.equal(existsSync(join(local, `.note.${suffix}.tmp`)), false);
  // Removing after an interrupted replacement does not resurrect the lane.
  await lanes.remove('note', { ifHash: contentHash(newFiles) });
  await lanes.reconcile();
  await assert.rejects(lanes.read('note'), laneCode('lane-not-found'));
  // A failed recovery keeps the only old copy; fixing it lets a retry restore it.
  const bad = laneFiles('bad', false);
  await writeLane(lanes, 'bad', bad);
  const badOld = join(local, `.bad.${suffix}.old`);
  await rename(join(local, 'bad'), badOld);
  await writeFile(join(badOld, 'LANE.md'), 'broken');
  await assert.rejects(lanes.reconcile(), laneCode('lane-invalid'));
  assert.equal(existsSync(join(badOld, 'LANE.md')), true);
  await writeFile(join(badOld, 'LANE.md'), bad['LANE.md']!);
  await lanes.reconcile();
  assert.equal((await lanes.read('bad')).hash, contentHash(bad));
  assert.equal(existsSync(badOld), false);
  // A pure new custom write interrupted before LANE.md does not block the lanes.
  const orphan = join(local, '.note.123.abcdef00.tmp');
  await mkdir(join(orphan, 'steps'), { recursive: true });
  await writeFile(join(orphan, 'steps/work.md'), 'partial');
  await lanes.reconcile();
  await lanes.reconcile();
  assert.ok((await lanes.list()).some(r => r.name === 'alpha'));
  assert.equal(existsSync(orphan), false);
  await writeLane(lanes, 'note', laneFiles('note', false));
  assert.equal((await lanes.read('note')).header.lane, 'note');
});

test('a handwritten lane takes briefs from the shared directory, and a save of it cut short blocks no later write', async t => {
  const { root, custom, lanes } = await setup(t);
  const { '_shared/steps/sync.md': sync, ...own } = laneFiles('mine');
  await writeCustom(custom, 'mine', own);
  await mkdir(join(custom, '_shared/steps'), { recursive: true });
  await writeFile(join(custom, '_shared/steps/sync.md'), sync!);
  const read = await lanes.read('mine');
  assert.equal(read.files['_shared/steps/sync.md'], sync);
  assert.equal((await lanes.list()).find(row => row.name === 'mine')?.hash, read.hash);
  await lanes.snapshot('mine', join(root, 'claimed'));
  assert.equal(await readFile(join(root, 'claimed/_shared/steps/sync.md'), 'utf8'), sync);

  // Killed while the new directory was still being written: the lane itself is whole.
  const tmp = join(custom, '.mine.1234.abcdef12.tmp');
  await mkdir(tmp);
  await lanes.reconcile();
  assert.equal(existsSync(tmp), false);
  // Killed between the two renames: the lane comes back.
  await rename(join(custom, 'mine'), join(custom, '.mine.1234.abcdef12.old'));
  await lanes.reconcile();
  assert.equal((await lanes.read('mine')).hash, read.hash);
  await writeLane(lanes, 'other', laneFiles('other'));
});

test('a removal cut short leaves no half lane: its name is free again and a built-in of that name reads', async t => {
  const { factory, custom, lanes } = await setup(t);
  await writeLane(lanes, 'mine', laneFiles('mine'));
  const { hash } = await lanes.read('mine');
  const code = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    const { rm } = fs.promises;
    fs.promises.rm = async (path, options) => {
      if (/^\\.?mine(\\.|$)/.test(path.split('/').at(-1)) && fs.existsSync(path + '/LANE.md')) { fs.unlinkSync(path + '/LANE.md'); process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
      return rm(path, options);
    };
    syncBuiltinESMExports();
    const { workflow } = await import('@polyforge/workflow');
    const [factory, custom, ifHash] = process.argv.slice(1);
    await workflow({ factory, custom }).lanes.remove('mine', { ifHash });`;
  const run = spawnSync(process.execPath, ['--conditions=source', '--input-type=module', '-e', code, factory, custom, hash], {
    cwd: join(import.meta.dirname, '../../..'), encoding: 'utf8',
  });
  assert.equal(run.signal, 'SIGKILL', run.stderr);
  await assert.rejects(lanes.read('mine'), laneCode('lane-not-found'));
  assert.equal((await lanes.list()).some(row => row.name === 'mine'), false);
  await writeFactoryLane(factory, 'mine');
  assert.equal((await lanes.read('mine')).builtin, true);
  await rm(join(factory, 'mine'), { recursive: true });
  await writeLane(lanes, 'mine', laneFiles('mine', true, ' again'));
  assert.match((await lanes.read('mine')).files['LANE.md']!, /again/);
  assert.deepEqual((await readdir(custom)).filter(name => name.startsWith('.')), []);
});

test('a first save that never finished does not hide a built-in that later takes its name', async t => {
  const { factory, custom, lanes } = await setup(t);
  await writeLane(lanes, 'mine', laneFiles('mine'));
  await rm(join(custom, 'mine'), { recursive: true });
  assert.equal((await lanes.list()).find(row => row.name === 'mine')?.pending, true);
  await writeFactoryLane(factory, 'mine', true, ' shipped');
  const row = (await lanes.list()).find(entry => entry.name === 'mine');
  assert.deepEqual([row?.builtin, row?.pending, row?.hash], [true, undefined, (await lanes.read('mine')).hash]);
  const [copy] = await lanes.listCopies();
  await lanes.writeCopy(copy!.id, { path: 'LANE.md', content: laneFiles('mine')['LANE.md']!.replace('lane: mine', 'lane: mine-2') });
  assert.equal((await lanes.saveCopy(copy!.id)).header.lane, 'mine-2');
});

test('custom writes do not trigger the claim crash point', async t => {
  const { factory, custom, lanes } = await setup(t);
  const code = "import { workflow } from '@polyforge/workflow'; const [f, c] = process.argv.slice(1); const l = workflow({ factory: f, custom: c }).lanes; const copy = await l.openCopy({ kind: 'new', name: 'note' }); await l.writeCopy(copy.id, { path: 'LANE.md', content: '---\\nformat: 1\\nlane: note\\nsummary: n\\nsteps: [{id: s, run: tool:sync}]\\n---\\n' }); await l.saveCopy(copy.id);";
  const run = spawnSync(process.execPath, ['--conditions=source', '--input-type=module', '-e', code, factory, custom], {
    cwd: join(import.meta.dirname, '../../..'), encoding: 'utf8', env: { ...process.env, PF_CRASH_AT: 'lane.briefs-published' },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal((await lanes.read('note')).header.lane, 'note');
});

test('a claim killed between its briefs and its header is not a frozen lane; the same claim again completes it', async t => {
  const { factory, root, custom, lanes } = await setup(t);
  const dest = join(root, 'claimed');
  const code = "import { workflow } from '@polyforge/workflow'; const [factory, custom, dest] = process.argv.slice(1); await workflow({ factory, custom }).lanes.snapshot('alpha', dest);";
  const run = spawnSync(process.execPath, ['--conditions=source', '--input-type=module', '-e', code, factory, custom, dest], {
    cwd: join(import.meta.dirname, '../../..'), encoding: 'utf8', env: { ...process.env, PF_CRASH_AT: 'lane.briefs-published' },
  });
  assert.equal(run.signal, 'SIGKILL', run.stderr);
  assert.deepEqual([existsSync(join(dest, 'steps/work.md')), existsSync(join(dest, 'LANE.md'))], [true, false]);
  const { pin } = await lanes.read('alpha');
  await assert.rejects(lanes.frozen(dest, pin));
  await lanes.snapshot('alpha', dest);
  assert.deepEqual((await lanes.frozen(dest, pin)).pin, pin);
});

test('writes and removals check the opened content and refuse stale or missing identities', async t => {
  const { lanes } = await setup(t);
  const files = laneFiles('gamma', false), hash = contentHash(files), wrong = 'sha256:' + '0'.repeat(64);
  await writeLane(lanes, 'gamma', files);
  await assert.rejects((lanes.remove as unknown as (name: string) => Promise<void>)('gamma'), laneCode('lane-conflict'));
  await assert.rejects(lanes.remove('gamma', { ifHash: wrong }), laneCode('lane-conflict'));
  await assert.rejects(writeLane(lanes, 'gamma', files, { ifHash: wrong }), laneCode('lane-conflict'));
  await lanes.remove('gamma', { ifHash: hash });
  await assert.rejects(lanes.remove('gamma', { ifHash: hash }), laneCode('lane-conflict'));
  await assert.rejects(writeLane(lanes, 'gamma', files, { ifHash: hash }), laneCode('lane-conflict'));
});

test('a step opens with the shipped working principles under their heading, then the step checklist, both word for word', async t => {
  const { stepHeader } = workflow({ factory: realFactory, custom: await temp(t, 'custom-') });
  const read = (name: string) => readFile(join(realFactory, '_shared', name), 'utf8');
  assert.equal(await stepHeader(), `## 工作原则\n\n${await read('principles.md')}\n\n${await read('step-header.md')}`);
});
