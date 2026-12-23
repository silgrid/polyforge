// carries: packages/execution/src/butler.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { candidatePicks } from '@polyforge/contract';

const doc = JSON.parse(readFileSync(new URL('../../../conformance/tables/candidate-vectors.json', import.meta.url), 'utf8')) as {
  cases: { input: string; butler: { harness: string; model: string; effort: string } | null }[];
};

test('the butler reads each shared case as its picks', { timeout: 5_000 }, () => {
  assert.ok(doc.cases.length > 0);
  for (const { input, butler } of doc.cases) {
    const picks = candidatePicks(input);
    assert.deepEqual(picks && { harness: picks.harness, model: picks.model, effort: picks.requested.effort ?? '' }, butler ?? undefined, input);
  }
});
