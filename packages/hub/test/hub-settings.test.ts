import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configFile, ConfigConflict } from '@polyforge/settings';
import { hubs } from '../src/index.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hub-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'config.toml');
  const file = configFile(path);
  return { file, service: hubs(file), text: () => readFileSync(path, 'utf8') };
}

const connection = { server: 'https://demo.invalid', api_key: 'dummy-one', user_id: 'example', machine_id: 'test' };

test('hub mutations never return keys, preserve them across edits and reject old revisions', async t => {
  const { service, text } = fixture(t);
  const saved = await service.add('sample', connection);
  const expected = { server: connection.server, user_id: 'example', machine_id: 'test' };
  assert.deepEqual(saved.value, expected);
  assert.deepEqual(service.list(), [{ name: 'sample', ...expected }]);
  assert.deepEqual(service.read('sample'), saved);
  await assert.rejects(service.add('sample', connection));
  const moved = await service.setServer('sample', 'https://other.invalid', saved);
  assert.match(text(), /dummy-one/);
  await assert.rejects(service.rotateKey('sample', 'dummy-two', saved), ConfigConflict);
  const rotated = await service.rotateKey('sample', 'dummy-two', moved);
  assert.doesNotMatch(text(), /dummy-one/);
  assert.match(text(), /dummy-two/);
  assert.notEqual(rotated.cas, moved.cas);
  assert.deepEqual(rotated.value, moved.value);
  const changed = await service.update('sample', { max_jobs: 3, heartbeat_every: '30s' }, rotated);
  assert.equal(changed.value?.max_jobs, 3);
  await assert.rejects(service.update('sample', { heartbeat_every: '0s' }, changed));
  await assert.rejects(service.setServer('sample', 'not an address', changed));
  await assert.rejects(service.rotateKey('sample', '', changed));
  assert.deepEqual(service.read('sample'), changed);
});

test('the default hub cannot be removed or lose its identity through settings', async t => {
  const { service } = fixture(t);
  const saved = await service.add('default', connection);
  await assert.rejects(service.remove('default', saved), /default/);
  assert.deepEqual(service.read('default'), saved);
});

test('removal drops just this connection and its mappings in a single write', async t => {
  const { service, file } = fixture(t);
  await assert.rejects(service.add('not a name', connection));
  const first = await service.add('sample', connection);
  await service.add('other', connection);
  const section = { workspace: '/demo' };
  await file.update(section, { name: 'demo', project: { a: { hub: 'sample' }, b: { hub: 'other' } } }, file.read(section));
  await service.remove('sample', first);
  assert.deepEqual(file.read(section).value, { name: 'demo', project: { b: { hub: 'other' } } });
  assert.equal(service.read('sample').value, undefined);
  assert.equal(service.list().length, 1);
});
