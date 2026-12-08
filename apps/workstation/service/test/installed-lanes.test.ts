// carries: apps/workstation/service/installed-lanes.ts
// The engine's launch over the host's installed lanes: a Bundle's workflows dir is synced into <data-dir>/workflows
// and the engine runs that tree; a development checkout's workflows dir runs as it is.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildOfficialSet, laneDirHash, OfficialFile } from '@polyforge/pf-core/workflow';
import { parseEngineArgs } from '@polyforge/pf-station/engine';
import { installedLaunch } from '../installed-lanes.ts';

const repoWorkflows = fileURLToPath(new URL('../../../../workflows', import.meta.url));
const T = { timeout: 60_000 };

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'installed-lanes-'));
  test.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

test('a Bundle\'s workflows dir is installed under the data dir and the engine runs the installed tree', T, () => {
  const d = tmp();
  const bundle = join(d, 'release', 'workflows');
  cpSync(repoWorkflows, bundle, { recursive: true });
  writeFileSync(join(bundle, OfficialFile), JSON.stringify(buildOfficialSet(bundle, '0.3.0-test')));
  const launch = parseEngineArgs(['--data-dir', join(d, 'data'), '--workflows-dir', bundle]);
  const got = installedLaunch(launch, {}, join(d, 'home'));
  assert.equal(got.workflowsDir, join(d, 'data', 'workflows'));
  assert.equal(got.dataDir, launch.dataDir);
  assert.equal(laneDirHash(join(got.workflowsDir, 'develop')), laneDirHash(join(bundle, 'develop')));
  assert.ok(existsSync(join(got.workflowsDir, '_installed.json')));
  // no data dir named: the default one under the environment's data dir
  const byEnv = installedLaunch(parseEngineArgs(['--workflows-dir', bundle]), { POLYFORGE_DATA_DIR: join(d, 'envdata') }, join(d, 'home'));
  assert.equal(byEnv.workflowsDir, join(d, 'envdata', 'workflows'));
});

test('a development checkout\'s workflows dir runs as it is; an installed tree that cannot be written throws', T, () => {
  const d = tmp();
  const launch = parseEngineArgs(['--data-dir', join(d, 'data'), '--workflows-dir', repoWorkflows]);
  assert.deepEqual(installedLaunch(launch, {}, join(d, 'home')), launch);
  assert.ok(!existsSync(join(d, 'data', 'workflows')));
  const bundle = join(d, 'release', 'workflows');
  cpSync(repoWorkflows, bundle, { recursive: true });
  writeFileSync(join(bundle, OfficialFile), JSON.stringify(buildOfficialSet(bundle, '0.3.0-test')));
  mkdirSync(join(d, 'ro'));
  writeFileSync(join(d, 'ro', 'workflows'), 'a file where the tree goes\n');
  assert.throws(() => installedLaunch(parseEngineArgs(['--data-dir', join(d, 'ro'), '--workflows-dir', bundle]), {}, join(d, 'home')), /EEXIST|ENOTDIR/);
});
