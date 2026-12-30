import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ProjectSettings } from '@polyforge/contract';
import { writeProjectSettings } from '../../../test/fixtures/project-settings.ts';
import { ConfigConflict, InvalidSettings, projectSettings, readProjectSettings, saveProjectSettings } from '../src/index.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'project-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { config: join(root, 'config.toml'), file: join(root, 'projects', 'demo', 'lib.ts.json') };
}

const all: ProjectSettings = {
  memory_policy: { record: ['decision'], skip: [] },
  default_workflow: '发布',
  workflows: { 发布: { agent: { note: '短一点', models: ['pi:p/m:high'] }, step: { build: { models: ['claude:m'], params: { mode: '' } }, lint: { skip: true }, merge: { by: 'human' } } } },
};

test("a project's settings round trip in a file of its own beside config.toml", t => {
  const { config, file } = fixture(t);
  const none = readProjectSettings(config, 'demo', 'lib.ts');
  assert.deepEqual([none.file, none.settings, projectSettings(config, 'demo', 'lib.ts')], [file, {}, {}]);
  const saved = saveProjectSettings(config, 'demo', 'lib.ts', all, none.settings_rev);
  assert.deepEqual([saved, projectSettings(config, 'demo', 'lib.ts')], [readProjectSettings(config, 'demo', 'lib.ts'), all]);
  assert.deepEqual([saved.file, saved.settings, statSync(file).mode & 0o777], [file, all, 0o600]);
  assert.deepEqual(projectSettings(config, 'other', 'lib.ts'), {});
  const before = readFileSync(file, 'utf8');
  assert.throws(() => saveProjectSettings(config, 'demo', 'lib.ts', {}, none.settings_rev), ConfigConflict);
  assert.equal(readFileSync(file, 'utf8'), before);
  writeFileSync(file, '{"default_workflow":"by hand"}');
  assert.throws(() => saveProjectSettings(config, 'demo', 'lib.ts', {}, saved.settings_rev), ConfigConflict);
  assert.deepEqual(projectSettings(config, 'demo', 'lib.ts'), { default_workflow: 'by hand' });
});

test('a file that cannot be used is refused by its path', t => {
  const { config, file } = fixture(t);
  const refused = (content: object | string) => {
    writeProjectSettings(config, 'demo', 'lib.ts', content);
    try { projectSettings(config, 'demo', 'lib.ts'); }
    catch (error) { return error as InvalidSettings; }
    assert.fail('the settings were taken');
  };
  const broken = refused('{"workflows":');
  assert.equal(broken.code, 'DAEMON-414');
  assert.ok(broken.detail.includes(file), broken.detail);
  assert.throws(() => readProjectSettings(config, 'demo', 'lib.ts'), { code: 'DAEMON-414' });
  for (const [content, problems, key] of [
    [{ models: ['pi:m'], memory_policy: { keep: [], skip: [] } }, { unknown: ['models', 'memory_policy.keep'] }, 'settings.models'],
    [{ default_workflow: 1 }, { unknown: [], invalid: 'default_workflow' }, 'settings.default_workflow'],
  ] as const) {
    const error = refused(content);
    assert.ok(error instanceof InvalidSettings);
    assert.deepEqual([error.code, error.file, error.problems], ['DAEMON-414', file, problems]);
    assert.ok(error.detail.startsWith('项目设置不合法：') && error.detail.includes(key) && error.detail.includes(file), error.detail);
    assert.deepEqual(readProjectSettings(config, 'demo', 'lib.ts').settings, content);
  }
});

test("the old models of a ticket's butler are those of the workflows asked about, and the file stays", t => {
  const { config, file } = fixture(t), old = { butler: { auto_run: 'yes', ticket: { models: ['pi:old'] } } };
  writeProjectSettings(config, 'demo', 'lib.ts', old);
  assert.deepEqual(projectSettings(config, 'demo', 'lib.ts'), {});
  assert.deepEqual(projectSettings(config, 'demo', 'lib.ts', ['develop']), { workflows: { develop: { agent: { models: ['pi:old'] } } } });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), old);
});
