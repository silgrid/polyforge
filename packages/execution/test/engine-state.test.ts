import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { configFile, defaultConfigPath, withEnv } from '@polyforge/settings';
import { localRegistry } from '../src/engine-state.ts';

test('engine down keeps repairable mappings separate by hub without disclosing connection secrets', async t => {
  const home = mkdtempSync(join(tmpdir(), 'registry-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  const path = defaultConfigPath(env);
  const file = configFile(path);
  const workspace = join(home, 'gone');
  const registry = () => withEnv(env, () => JSON.parse(localRegistry('offline')));
  assert.deepEqual(registry().profiles.map((p: { profile: string }) => p.profile), ['default']);
  for (const hub of ['z', 'default', 'a']) {
    await file.update({ hub }, { server: `https://${hub}.invalid`, api_key: 'fixture-value' }, file.read({ hub }));
  }
  await file.update({ workspace }, { name: 'missing', project: { first: { hub: 'default' }, other: { hub: 'a' } } }, file.read({ workspace }));
  const disabled = { workspace: join(home, 'disabled') };
  await file.update(disabled, { name: 'disabled', disabled: true, project: { hidden: { hub: 'z' } } }, file.read(disabled));
  const doc = registry();
  assert.equal(doc.dir, dirname(path));
  assert.deepEqual(doc.profiles.map((p: { profile: string }) => p.profile), ['default', 'a', 'z']);
  for (const p of doc.profiles) {
    assert.equal(p.file, path);
    assert.equal(p.state, 'degraded');
    assert.equal(p.execution_disabled, 'offline');
    assert.equal(p.running + p.pending, 0);
  }
  assert.deepEqual(doc.index, [
    { workspace, profile: 'default', projects: ['first'] },
    { workspace, profile: 'a', projects: ['other'] },
  ]);
  assert.doesNotMatch(JSON.stringify(doc), /api_key|fixture-value|hidden/);
  await file.update({ hub: 'a' }, { server: 'https://default.invalid' }, file.read({ hub: 'a' }));
  const conflict = registry();
  assert.equal(conflict.profiles[1].state, 'invalid');
  assert.match(conflict.profiles[1].reason, /conflicts/);
  assert.deepEqual(conflict.index, [doc.index[0]]);
  assert.equal(localRegistry('offline', path), JSON.stringify(conflict));
});
