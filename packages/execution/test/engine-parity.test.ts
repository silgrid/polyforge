// carries: packages/execution/src/guard/index.ts packages/workflow/src/engine/guard.ts packages/execution/src/tools/index.ts packages/workflow/src/engine/run.ts packages/execution/src/tools/start.ts packages/workflow/src/engine/start.ts packages/execution/src/butler/index.ts packages/workflow/src/engine/butler.ts
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { perform, plays, type Row } from './engine-parity/play.ts';

const dir = join(import.meta.dirname, 'engine-parity');
const names = ['smooth', 'rework', 'side-by-side', 'ask', 'queue', 'restart'];

test('the six samples are there, and nothing else', () => {
  assert.deepEqual(Object.keys(plays), names);
  assert.deepEqual(readdirSync(dir).filter(file => file.endsWith('.json')).sort(), names.map(name => `${name}.json`).sort());
});

describe('a ticket goes as it did before the engine moved', { concurrency: true }, () => {
  for (const name of names) test(name, async () => {
    const before = JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8')) as Row[];
    for (const channel of plays[name]!.filled) assert.ok(before.some(([at]) => at === channel), `the sample has no ${channel}`);
    const now = await perform(name);
    const at = now.findIndex((row, i) => JSON.stringify(row) !== JSON.stringify(before[i]));
    assert.deepEqual(now[at], before[at], `call ${at}`);
    assert.equal(now.length, before.length);
  });
});
