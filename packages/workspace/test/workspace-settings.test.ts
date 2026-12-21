import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configFile, ConfigConflict } from '@polyforge/settings';
import { workspaces } from '../src/index.ts';

const root = '/demo';
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = configFile(join(dir, 'config.toml'));
  for (const hub of ['first', 'other']) {
    await file.update({ hub }, { server: 'https://demo.invalid' }, file.read({ hub }));
  }
  await file.update('host', { default_models: ['pi:host'] }, file.read('host'));
  return workspaces(file);
}

test('directory registration, display name, disabled state and path resolution share the same section', async t => {
  const service = await fixture(t);
  const initial = await service.add(root, 'Example');
  assert.deepEqual(service.list(), [{ path: root, name: 'Example', disabled: false, projects: {} }]);
  assert.equal(service.resolve('/demo/src')?.path, root);
  assert.equal(service.resolve('/demolition'), undefined);
  await assert.rejects(service.add('/demo/nested', 'Nested'));
  await assert.rejects(service.add(root, 'Duplicate'));
  await assert.rejects(service.add('relative', 'Invalid'));
  const renamed = await service.rename(root, 'New', initial);
  const stopped = await service.setDisabled(root, true, renamed);
  assert.equal(service.list()[0].name, 'New');
  assert.equal(service.resolve(root), undefined);
  await assert.rejects(service.remove(root, renamed), ConfigConflict);
  await service.remove(root, stopped);
  assert.deepEqual(service.list(), []);
});

test('project identity includes the hub; a second binding of the same identity fails atomically', async t => {
  const service = await fixture(t);
  const a = await service.add(root, 'One');
  const b = await service.add('/another', 'Two');
  const mapped = await service.mapProject(root, 'lib', 'first', a);
  await assert.rejects(service.mapProject('/another', 'lib', 'first', b));
  await assert.rejects(service.mapProject('/another', 'lib', 'absent', b));
  await service.mapProject('/another', 'lib', 'other', b);
  assert.equal(service.resolve('/another')?.projects.lib.hub, 'other');
  await service.mapProject(root, 'lib', null, mapped);
  assert.deepEqual(service.resolve(root)?.projects, {});
});

test('re-binding keeps only the hub and a disabled workspace stops resolving', async t => {
  const service = await fixture(t);
  const first = await service.add(root, 'Demo');
  const mapped = await service.mapProject(root, 'lib', 'first', first);
  assert.deepEqual(service.read(root).value?.project?.lib, { hub: 'first' });
  const rebound = await service.mapProject(root, 'lib', 'other', mapped);
  assert.equal(service.resolve(root)?.projects.lib.hub, 'other');
  const stopped = await service.setDisabled(root, true, rebound);
  assert.equal(service.read(root).value?.project?.lib.hub, 'other');
  assert.equal(service.resolve(root), undefined);
  await service.remove(root, stopped);
  assert.deepEqual(service.list(), []);
});
