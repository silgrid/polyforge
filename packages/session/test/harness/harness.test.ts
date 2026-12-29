import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as harness from '../../src/harness/index.ts';
import { CandidateError, Claude, Pi } from '@polyforge/contract/host';

test('TestCandidateVectors: parseCandidate gives the Go parse and refusal of every shared case', { timeout: 5_000 }, () => {
  const doc = JSON.parse(readFileSync(new URL('../../../../conformance/tables/candidate-vectors.json', import.meta.url), 'utf8')) as {
    cases: { input: string; pf: { harness: string; model: string; effort: string } | { error: string } }[];
  };
  assert.ok(doc.cases.length > 0);
  assert.equal(harness.normalizeCandidate('  pi : x/y '), 'pi:x/y');
  for (const { input, pf } of doc.cases) {
    if ('error' in pf) assert.throws(() => harness.parseCandidate(input), (e: Error) => e instanceof CandidateError && e.message === pf.error, input);
    else assert.deepEqual({ ...harness.parseCandidate(input) }, pf, input);
  }
});

test('TestEffortArgs', { timeout: 5_000 }, () => {
  const cases: [harness.Candidate, string][] = [
    [{ harness: Pi, model: 'x/y', effort: 'high' }, '--thinking high'],
    [{ harness: Claude, model: 'm', effort: 'xhigh' }, '--effort xhigh'],
    [{ harness: Pi, model: 'x/y', effort: '' }, ''],
    [{ harness: Claude, model: 'm', effort: '' }, ''],
  ];
  for (const [c, want] of cases) assert.equal((harness.effortArgs(c) ?? []).join(' '), want);
  assert.equal(harness.effortArgs({ harness: Pi, model: 'x', effort: '' }), null);
  assert.equal(harness.effortArgs({ harness: 'opencode', model: 'x', effort: 'high' }), null);
});

test('Of: an absent harness is pi', { timeout: 5_000 }, () => {
  assert.equal(harness.of(''), Pi);
  assert.equal(harness.of(undefined), Pi);
  assert.equal(harness.of(Claude), Claude);
});
