// pimodels.test.ts — the Cell's pi models.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readPiModels } from '../src/config/pimodels.ts';
import { tempDir } from './config-helpers.ts';

const T = { timeout: 10_000 };

test('readPiModels: provider/id and the unique bare id; missing or unparsable is null', T, async () => {
  const d = tempDir('pimodels-');
  assert.equal(await readPiModels(d), null);
  mkdirSync(join(d, 'step-agent'));
  writeFileSync(join(d, 'step-agent', 'models.json'), '{"providers": [1]}');
  assert.equal(await readPiModels(d), null);
  writeFileSync(join(d, 'step-agent', 'models.json'), JSON.stringify({ providers: { a: { models: [{ id: 'm1' }, { id: 'both' }] }, b: { models: [{ id: 'both' }, null, { id: '' }] } } }));
  assert.deepEqual([...(await readPiModels(d))!].sort(), ['a/both', 'a/m1', 'b/both', 'm1']);
});
