// pimodels.test.ts — the Cell's pi models and the dispatch-time narrowing of each step's chain (polyforge#316).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readPiModels, runnableChains } from '../src/config/pimodels.ts';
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

test('runnableChains: drops pi candidates the Cell lacks, falls back to the narrowed default row, keeps present-empty and claude', T, () => {
  const accept = new Set(['p/ok']);
  const lists = new Map([
    ['mixed', ['pi:p/gone', 'claude:c', 'pi:p/ok:high']],
    ['gone', ['pi:p/gone']],
    ['empty', []],
    ['odd', ['not-a-candidate']],
  ]);
  let r = runnableChains(lists, accept, new Map([['default', ['pi:p/nope', 'pi:p/ok']], ['cheap', ['claude:never-read']]]));
  assert.deepEqual(Object.fromEntries(r.lists), { mixed: ['claude:c', 'pi:p/ok:high'], gone: ['pi:p/ok'], empty: [], odd: ['not-a-candidate'] });
  assert.deepEqual(r.unrunnable, []);
  r = runnableChains(lists, accept, new Map([['default', ['pi:p/nope']]]));
  assert.deepEqual(r.lists.get('gone'), []);
  assert.deepEqual(r.unrunnable, ['gone']);
  assert.deepEqual(runnableChains(lists, accept, null).unrunnable, ['gone']);
});
