import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configModels, projectHub } from '../src/renderer/workflow-models.ts';

test('workflow models read host defaults from config and project chains from AIHub project settings', () => {
  const config = {
    host: { value: { default_models: ['pi:host/a', 'claude:host/b'] } },
    workspace: { '/ws': { value: { project: { demo: { hub: 'team', models: ['pi:from-config'] } } } } },
  };
  assert.equal(projectHub(config, '/ws', 'demo'), 'team');
  assert.equal(projectHub(config, '/ws', 'missing'), undefined);
  const settings = { settings: { models: ['pi:project'], workflows: {
    develop: { step: { build: { models: ['claude:step'] }, empty: { models: [] } } },
    ship: { step: { build: { models: ['pi:other'] } } },
  } }, settings_rev: 3 };
  assert.deepEqual(configModels(config, settings, '/ws', 'demo', 'develop'), {
    host: ['pi:host/a', 'claude:host/b'], project: ['pi:project'], steps: { build: ['claude:step'] },
  });
  assert.deepEqual(configModels(config, settings, '/ws', 'demo', 'ship'), {
    host: ['pi:host/a', 'claude:host/b'], project: ['pi:project'], steps: { build: ['pi:other'] },
  });
  assert.deepEqual(configModels(config, settings, '/ws', 'demo'), {
    host: ['pi:host/a', 'claude:host/b'], project: ['pi:project'],
  });
  assert.deepEqual(configModels(config, undefined, '/ws', 'demo', 'develop'), { host: ['pi:host/a', 'claude:host/b'] });
  assert.deepEqual(configModels(config, { settings: { models: [] } }, '/ws', 'demo', 'develop'), { host: ['pi:host/a', 'claude:host/b'], project: [] });
});
