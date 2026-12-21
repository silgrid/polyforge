import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configFile } from '../src/index.ts';
import { importLegacyProjectSettings, importedProjectSettings, pendingProjectImportFiles, pendingProjectSettings, resolvePendingImport } from '../src/project-import.ts';

function fixture(t: TestContext, source: string) {
  const root = mkdtempSync(join(tmpdir(), 'import-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, 'config.toml'), data = join(root, 'data');
  writeFileSync(config, source, { mode: 0o600 });
  return { config, data };
}

test('legacy project keys move out of config once into a pending file with their original shape', async t => {
  const { config, data } = fixture(t, `[hub.default]
server = "http://hub.invalid"
[workspace."/ws"]
name = "ws"
project.p.hub = "default"
project.p.models = ["pi:a"]
project.p.butler.auto_start = true
project.q.hub = "default"
` );
  const imported = await importLegacyProjectSettings(config, data, () => new Date('2026-01-02T03:04:05Z'));
  assert.deepEqual(imported, [{ hub: 'default', project: 'p', workspace: '/ws', settings: { models: ['pi:a'], butler: { auto_start: true } } }]);
  const doc = configFile(config).read({ workspace: '/ws' }).value!;
  assert.deepEqual(doc.project!.p, { hub: 'default' });
  assert.deepEqual(doc.project!.q, { hub: 'default' });
  const files = pendingProjectImportFiles(data);
  assert.equal(files.length, 1);
  assert.match(files[0]!.path, /project-settings-2026-01-02T03-04-05-000Z\.json$/);
  assert.deepEqual(pendingProjectSettings(data, 'default', 'p'), { models: ['pi:a'], butler: { auto_start: true } });
  assert.deepEqual(importedProjectSettings(pendingProjectSettings(data, 'default', 'p')!), { models: ['pi:a'], butler: { auto_run: true } });
  assert.deepEqual(importedProjectSettings({ butler: { auto_start: true, auto_run: false } }), { butler: { auto_run: false } });
  assert.deepEqual(await importLegacyProjectSettings(config, data), []);
  assert.equal(pendingProjectImportFiles(data).length, 1);
});

test('no old keys writes no pending file', async t => {
  const { config, data } = fixture(t, `[hub.default]
server = "http://hub.invalid"
[workspace."/ws"]
name = "ws"
project.p.hub = "default"
`);
  const before = readFileSync(config, 'utf8');
  assert.deepEqual(await importLegacyProjectSettings(config, data), []);
  assert.equal(existsSync(join(data, 'imports')), false);
  assert.equal(readFileSync(config, 'utf8'), before);
});

test('resolved entries archive the old keys; a completely resolved pending file is renamed', async t => {
  const { config, data } = fixture(t, `[hub.default]
server = "http://hub.invalid"
[workspace."/ws"]
name = "ws"
project.p.hub = "default"
project.p.models = ["pi:a"]
project.q.hub = "default"
project.q.models = ["pi:b"]
`);
  const imported = await importLegacyProjectSettings(config, data);
  const [file] = pendingProjectImportFiles(data);
  assert.ok(file);
  resolvePendingImport(file.path, [imported[0]!]);
  const pending = pendingProjectImportFiles(data);
  assert.deepEqual(pending.flatMap(row => row.entries.map(entry => entry.project)), ['q']);
  const names = readdirSync(join(data, 'imports')).sort();
  assert.equal(names.length, 2);
  const archived = names.find(name => name.endsWith('.archived.json'))!;
  assert.deepEqual(JSON.parse(readFileSync(join(data, 'imports', archived), 'utf8')).pending, [imported[0]]);
  resolvePendingImport(pending[0]!.path, [imported[1]!]);
  assert.equal(pendingProjectImportFiles(data).length, 0);
  assert.ok(!existsSync(pending[0]!.path));
  assert.deepEqual(JSON.parse(readFileSync(join(data, 'imports', archived), 'utf8')).pending, [imported[0], imported[1]]);

  const one = fixture(t, `[hub.default]
server = "http://hub.invalid"
[workspace."/ws"]
name = "ws"
project.p.hub = "default"
project.p.models = ["pi:a"]
`);
  const [entry] = await importLegacyProjectSettings(one.config, one.data);
  const [single] = pendingProjectImportFiles(one.data);
  resolvePendingImport(single!.path, [entry!]);
  assert.equal(pendingProjectImportFiles(one.data).length, 0);
  assert.equal(existsSync(single!.path), false);
  assert.match(readdirSync(join(one.data, 'imports'))[0]!, /\.archived\.json$/);
});
