import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { configFile, isPlaceholder, normalizeModels, PlaceholderPrefix, type ProjectSettings } from '@polyforge/settings';
import { projectModels, taskModels, workspaces } from '../src/index.ts';
import { tempDir } from './temporary.ts';

const errText = (fn: () => unknown): string => {
  try { fn(); } catch (e) { return (e as Error).message; }
  return '';
};

test('TestNormalizeModels', () => {
  assert.deepStrictEqual(normalizeModels([' pi:a/x ', 'claude: claude-opus-5-5']), ['pi:a/x', 'claude:claude-opus-5-5']);
  assert.deepStrictEqual(normalizeModels(['pi:a/x:low', 'pi:a/x : high', 'pi:a/x']), ['pi:a/x:low', 'pi:a/x:high', 'pi:a/x'], 'effort chain');
  const cases: Record<string, [string[] | null, string]> = {
    'empty list': [null, 'models list is empty'],
    'empty id': [['pi:a', ''], 'empty candidate'],
    'blank id': [['pi:a', '  '], 'empty candidate'],
    duplicate: [['pi:a', 'pi:b', ' pi: a'], 'repeats "pi:a"'],
    'no prefix': [['example-gateway/model-a'], '"example-gateway/model-a" needs a harness prefix (pi:… or claude:… or antigravity:…)'],
    'unknown prefix': [['codex:gpt-6'], 'unknown harness prefix "codex"'],
    'empty model': [['claude:'], 'names no model'],
    'claude effort': [['pi:a:off', 'claude:m:off'], 'effort "off" is not accepted by claude'],
    'effort dup': [['pi:a:high', 'pi: a : high'], 'repeats "pi:a:high"'],
  };
  for (const [name, [input, want]] of Object.entries(cases)) {
    const msg = errText(() => normalizeModels(input));
    assert.ok(msg !== '' && msg.includes(want), `${name}: err ${msg}, want ${want}`);
  }
  assert.equal(errText(() => normalizeModels([])), 'models list is empty');
  assert.equal(errText(() => normalizeModels(['pi:a', ' '])), 'models list has an empty candidate');
  assert.equal(errText(() => normalizeModels(['pi:a', 'pi: a'])), 'models list repeats "pi:a"');
});

test('placeholder prefixes are recognized only on valid model names', () => {
  assert.ok(isPlaceholder('pi:example-gateway/model-a'));
  assert.ok(isPlaceholder('claude:example-x'));
  assert.ok(!isPlaceholder('pi:prov/example-not-a-prefix'));
  assert.ok(!isPlaceholder('nope'));
  assert.ok(!isPlaceholder('pi:example'));
  assert.equal(PlaceholderPrefix, 'example-');
});

test('TestTaskModelsPrecedence', () => {
  const models = ['pi:default'];
  const host = ['pi:host/default'];
  const hub = 'demo';
  assert.deepEqual(taskModels({ hub, models, task: { models: ['pi:task'] } }, host), ['pi:task']);
  assert.deepEqual(taskModels({ hub, models }, host), models);
  assert.equal(taskModels({ hub, step: { code: { models: ['pi:code'] } } }), undefined);
  assert.deepEqual(taskModels({ hub, models, task: { models: [] } }, host), []);
  assert.deepEqual(taskModels({ hub, models: [] }, host), []);
  assert.deepEqual(taskModels({ hub, step: { code: { models: ['pi:code'] } } }, host), host);
});

test('projectModels prefers project models, falls back to host defaults, and keeps an explicit empty list', () => {
  const host = ['pi:host/default'];
  assert.deepEqual(projectModels({ models: ['pi:project'] }, host), ['pi:project']);
  assert.deepEqual(projectModels({}, host), host);
  assert.deepEqual(projectModels({ models: [] }, host), []);
  assert.equal(projectModels({}, undefined), undefined);
});

async function fixture() {
  const path = tempDir();
  const file = configFile(join(path, 'config.toml'));
  const hub = 'demo';
  await file.update({ hub }, { server: 'https://example.invalid' }, file.read({ hub }));
  const service = workspaces(file);
  const version = await service.mapProject(path, 'p', hub, await service.add(path, 'Example'));
  const update = (patch: Partial<ProjectSettings>) => service.updateProject(path, 'p', patch, version);
  return { service, path, version, update };
}

test('TestLoadTaskKeyRefusesNonModelKeys', async () => {
  const { service, path, version, update } = await fixture();
  for (const key of ['max_tokens', 'max_duration', 'params', 'by', 'skip', 'attrs']) {
    await assert.rejects(update({ task: { models: ['pi:a'], [key]: 5 } }), new RegExp(`task\\.${key}`));
    assert.deepEqual(service.read(path), version);
  }
  await update({ task: { models: ['pi:a', 'claude:b'] } });
  assert.deepEqual(service.taskModels(path, 'p'), ['pi:a', 'claude:b']);
});

test('workspace parameters parse', async () => {
  const { service, path, version, update } = await fixture();
  const at = 'a'.repeat(256);
  for (const params of [{ Image: 'x' }, { ['a'.repeat(65)]: 'x' }, { image: 'a\nb' }, { image: 'a\rb' },
    { image: at + 'b' }, { image: '你'.repeat(86) }, { image: 3 }, 'image', {}]) {
    await assert.rejects(update({ step: { fix: { params } } } as Partial<ProjectSettings>), /fix\.params/);
    assert.deepEqual(service.read(path), version);
  }
  const step = {
    fix: { params: { image: 'reg/img:1', aux: '', text: at } }, code: { models: ['pi:c'], params: { image: 'x' } },
    spec: { skip: true, params: { image: 'y' } },
  };
  await update({ step });
  assert.deepEqual(service.project(path, 'p')?.step, step);
});

test('human execution mode belongs to a step and excludes a skip', async () => {
  const { service, path, version, update } = await fixture();
  for (const merge of [{ skip: true, by: 'human' }, { by: 'lane' }, { by: true }, { by: '' },
    { attrs: {} }, { models: ['pi:a', 'pi:a'] }, { models: ['invalid'] }, {}]) {
    await assert.rejects(update({ step: { merge } } as Partial<ProjectSettings>), /step\.merge/);
    assert.deepEqual(service.read(path), version);
  }
  await update({ step: { merge: { models: ['pi:m'], by: 'human' }, fix: { skip: true } } });
  assert.deepEqual(service.stepSettings(path, 'p', 'merge'), { models: ['pi:m'], by: 'human' });
  assert.equal(service.stepSettings(path, 'p', 'fix').skip, true);
});
