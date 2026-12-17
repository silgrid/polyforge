import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configFile } from '@polyforge/settings';
import { conflictingWorkspace, registeredWorkspacePaths } from '../src/index.ts';

test('registered workspace paths come from the config reader and a broken config lists none', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-boundary-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.toml');
  const file = configFile(path);
  for (const workspace of ['/workspace/osp-ws', '/workspace/other']) {
    await file.update({ workspace }, { name: workspace.split('/').at(-1)! }, file.read({ workspace }));
  }
  assert.deepEqual(registeredWorkspacePaths(file), ['/workspace/osp-ws', '/workspace/other']);
  assert.equal(conflictingWorkspace('/root/.local', registeredWorkspacePaths(file)), undefined);
  assert.equal(conflictingWorkspace('/workspace/osp-ws/repo/.local', ['/workspace/osp-ws']), '/workspace/osp-ws');
  assert.equal(conflictingWorkspace('/workspace/osp-ws', ['/workspace/osp-ws/.local']), '/workspace/osp-ws/.local');
  await writeFile(path, '[workspace."/broken"\nname = ', { mode: 0o600 });
  assert.deepEqual(registeredWorkspacePaths(file), []);
});
