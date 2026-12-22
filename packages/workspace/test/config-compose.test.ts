import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { configFile, isPlaceholder, normalizeModels, PlaceholderPrefix } from '@polyforge/settings';
import { projectButlerModels, projectModels, taskModels, ticketButlerModels, workspaces } from '../src/index.ts';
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
  assert.deepEqual(taskModels({ models, task: { models: ['pi:task'] } }, host), ['pi:task']);
  assert.deepEqual(taskModels({ models }, host), models);
  assert.equal(taskModels({ workflows: { develop: { step: { code: { models: ['pi:code'] } } } } }), undefined);
  assert.deepEqual(taskModels({ models, task: { models: [] } }, host), []);
  assert.deepEqual(taskModels({ models: [] }, host), []);
  assert.deepEqual(taskModels({ workflows: { develop: { step: { code: { models: ['pi:code'] } } } } }, host), host);
});

test('projectModels prefers project models, falls back to host defaults, and keeps an explicit empty list', () => {
  const host = ['pi:host/default'];
  assert.deepEqual(projectModels({ models: ['pi:project'] }, host), ['pi:project']);
  assert.deepEqual(projectModels({}, host), host);
  assert.deepEqual(projectModels({ models: [] }, host), []);
  assert.equal(projectModels({}, undefined), undefined);
});

test('butler model chains fall back ticket then project butler then project then host defaults', () => {
  const host = ['pi:host/default'];
  const chain = {
    models: ['pi:project'],
    butler: { project: { models: ['pi:butler-project'] }, ticket: { models: ['pi:butler-ticket'] } },
  };
  assert.deepEqual(projectButlerModels(chain, host), ['pi:butler-project']);
  assert.deepEqual(ticketButlerModels(chain, host), ['pi:butler-ticket']);
  assert.deepEqual(projectButlerModels({ ...chain, butler: { ticket: { models: ['pi:butler-ticket'] } } }, host), ['pi:project']);
  assert.deepEqual(ticketButlerModels({ ...chain, butler: { ticket: { models: ['pi:butler-ticket'] } } }, host), ['pi:butler-ticket']);
  assert.deepEqual(projectButlerModels({ ...chain, butler: { project: { models: ['pi:butler-project'] }, ticket: { models: ['pi:butler-ticket'] } } }, host), ['pi:butler-project']);
  assert.deepEqual(ticketButlerModels({ models: ['pi:project'] }, host), ['pi:project']);
  assert.deepEqual(ticketButlerModels({}, host), host);
  assert.equal(ticketButlerModels({}, undefined), undefined);
  assert.deepEqual(ticketButlerModels({ ...chain, butler: { project: { models: ['pi:butler-project'] }, ticket: { models: [] } } }, host), []);
  assert.deepEqual(ticketButlerModels({ ...chain, butler: { project: { models: [] } } }, host), []);
  assert.deepEqual(projectButlerModels({ ...chain, butler: { project: { models: [] } } }, host), []);
});

test('binding writes store only the hub and legacy config project keys are refused', async () => {
  const path = tempDir();
  const file = configFile(join(path, 'config.toml'));
  await file.update({ hub: 'demo' }, { server: 'https://example.invalid' }, file.read({ hub: 'demo' }));
  const service = workspaces(file);
  const version = await service.mapProject(path, 'p', 'demo', await service.add(path, 'Example'));
  assert.deepEqual(service.read(path).value?.project?.p, { hub: 'demo' });
  await assert.rejects(file.update({ workspace: path }, { project: { p: { hub: 'demo', models: ['pi:a'] } } as never }, version), /设置 › AIHub › 项目/);
  assert.deepEqual(service.read(path), version);
});
