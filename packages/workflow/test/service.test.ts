import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash, workflow, type LaneFiles } from '../src/index.ts';

const factory = join(import.meta.dirname, '../../../workflows');

test('all factory definitions freeze with real briefs at their declared paths', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'factory-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const { lanes } = workflow({ workspace, factory, version: 1 });
  const names = (await readdir(factory, { withFileTypes: true })).filter(d => d.isDirectory() && !d.name.startsWith('_'));
  assert.equal(names.length, 6);
  assert.equal((await lanes.list()).length, names.length);
  for (const { name } of names) {
    const dest = join(workspace, name);
    const { header } = await lanes.snapshot(name, dest);
    assert.equal(header.lane, name);
    for (const { brief } of header.steps) {
      if (brief) assert.ok((await readFile(join(dest, brief), 'utf8')).trim());
    }
  }
});

test('handbook and lane edits shadow factory files until reset', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'workspace-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const root = join(workspace, 'factory');
  await mkdir(join(root, '_butler'), { recursive: true });
  await writeFile(join(root, '_butler/handbook.md'), 'factory');
  const { handbook } = workflow({ workspace, factory: root, version: 1 });
  assert.equal(await handbook.read(), 'factory');
  await handbook.write('custom');
  assert.equal(await handbook.read(), 'custom');
  await handbook.reset();
  assert.equal(await handbook.read(), 'factory');
  const { lanes } = workflow({ workspace, factory, version: 1 });
  const original = await lanes.read('develop');
  const files = { ...original.files, 'LANE.md': original.files['LANE.md'] + '\nedit' };
  await lanes.write('develop', files);
  assert.equal((await lanes.read('develop')).pin.source, 'workspace');
  await lanes.copy('develop', 'mine');
  const copy = await lanes.read('mine');
  assert.match(copy.files['LANE.md'], /edit/);
  assert.equal(copy.header.lane, 'mine');
  await assert.rejects(lanes.write('mine', { 'LANE.md': copy.files['LANE.md'] }), /brief/);
  await assert.rejects(lanes.reset('..'));
  await lanes.reset('develop');
  assert.deepEqual(await lanes.read('develop'), original);
});

test('install records the selected version and gives the workspace an independent editable copy', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'registry-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const files: LaneFiles = {
    'LANE.md': '---\nlane: tiny\nformat: 1\nsummary: tiny\nsteps: [{id: test, run: session, brief: test.md}]\n---\n',
    'test.md': 'run',
  };
  let installed = 0;
  const registry = {
    async list() { return [{ name: 'tiny', version: 2 }]; },
    async archive() { return { ...files }; },
    async install(name: string, version: number) { assert.equal(name, 'tiny'); installed = version; },
    async publish(name: string, copy: LaneFiles) { assert.equal(copy['test.md'], 'edit'); return { name, version: 3 }; },
  };
  const { lanes } = workflow({ workspace, factory, version: 1, registry });
  assert.ok((await lanes.list()).some(row => row.source === 'registry' && row.version === 2));
  await lanes.install('tiny', 2);
  assert.equal(installed, 2);
  await lanes.write('tiny', { ...files, 'test.md': 'edit' });
  assert.equal((await lanes.publish('tiny')).version, 3);
  const pin = { name: 'tiny', source: 'registry', version: 2, hash: contentHash(files) } as const;
  assert.deepEqual((await lanes.snapshot('tiny', join(workspace, 'frozen'), pin)).pin, pin);
  assert.equal((await lanes.read('tiny')).files['test.md'], 'edit');
  await lanes.reset('tiny');
  await assert.rejects(lanes.read('tiny'));
});
